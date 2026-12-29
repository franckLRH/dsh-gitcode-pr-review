import assert from 'node:assert/strict'
import test from 'node:test'
import {
  autoBudgetSettings,
  buildReviewContext,
  coverageWarnings,
  estimateTokens,
  mergeBatchResults,
  planReviewBatches,
} from '../review.js'
import { normalizeSettings } from '../index.js'

const HEAD = 'a'.repeat(40)
const pull = {
  title: 'budget test',
  body: '',
  state: 'open',
  user: { login: 'author' },
  base: { ref: 'master', sha: 'b'.repeat(40) },
  head: { ref: 'feature', sha: HEAD },
}

function makeFile(index, lines, width = 64) {
  const path = `src/mod_${index}.py`
  const diff = `@@ -0,0 +1,${lines} @@\n` + Array.from({ length: lines }, (_, line) => `+${'x'.repeat(width)} ${line}`).join('\n')
  return {
    filename: path,
    additions: lines,
    deletions: 0,
    patch: { diff, new_file: true, new_path: path, old_path: path },
  }
}

// 11 files, one of them 320 lines: the shape that used to exhaust 60k / 20k budgets.
const files = [90, 90, 90, 90, 90, 320, 90, 90, 90, 90, 90].map((lines, index) => makeFile(index + 1, lines))
const paths = new Set(files.map((file) => file.filename))

function fakeClient() {
  return {
    async listFiles() { return files },
    async listComments() { return [] },
    async getContents(_owner, _name, path) { return paths.has(path) ? 'source line\n'.repeat(120) : null },
    async listDirectory() { return [] },
  }
}

const baseSettings = {
  maxDiffCharsPerFile: 40_000,
  maxTotalDiffChars: 120_000,
  maxFileContextChars: 20_000,
  maxTotalFileContextChars: 60_000,
  maxContextFiles: 40,
  maxExistingComments: 60,
  maxProjectContextChars: 18_000,
  projectSearchTerms: 6,
  localRepoRoots: [],
  localRepos: {},
}

async function build(settings, extra = {}) {
  return buildReviewContext({
    client: fakeClient(),
    settings,
    owner: 'Ascend',
    name: 'fbgemm-ascend',
    number: 766,
    pull,
    signal: undefined,
    onProgress: () => {},
    ...extra,
  })
}

test('default budgets now cover the PR #766 shape (11 files, ~82k annotated diff chars)', async () => {
  const defaults = normalizeSettings({})
  assert.equal(defaults.maxDiffCharsPerFile, 40_000)
  assert.equal(defaults.maxTotalDiffChars, 120_000)
  assert.equal(defaults.maxTotalFileContextChars, 60_000)

  const context = await build(defaults)
  assert.equal(context.fileCount, 11)
  assert.equal(context.reviewedFiles, 11)
  assert.deepEqual(context.truncatedDiffs, [])
  assert.equal(context.omitted.some((line) => line.includes('未展开 diff') || line.includes('diff 被截断')), false)
  assert.match(context.text, /本次展开 diff 的文件：11 \/ 11/)
  assert.deepEqual(coverageWarnings(context), [])
})

test('the old 60k / 20k budgets truncated and skipped files; warnings now say both', async () => {
  const context = await build({
    ...baseSettings,
    maxDiffCharsPerFile: 20_000,
    maxTotalDiffChars: 60_000,
    maxTotalFileContextChars: 40_000,
  })
  assert.equal(context.fileCount, 11)
  assert.ok(context.reviewedFiles < 11, 'the old budget does not fit all files')
  assert.ok(context.truncatedDiffs.length > 0, 'a large included file is truncated under the old per-file cap')
  assert.ok(context.truncatedDiffs.some((item) => item.path === 'src/mod_6.py' && item.limit === 'per-file'))
  assert.ok(context.omitted.some((line) => line.includes('未展开 diff 的文件')))
  assert.ok(context.omitted.some((line) => line.includes('diff 被截断') && line.includes('src/mod_6.py')))
  assert.match(context.text, /## 上下文缺失或截断说明/)

  const warnings = coverageWarnings(context)
  assert.ok(warnings.some((line) => line.includes('只展开了其中') && line.includes('未检视')))
  assert.ok(warnings.some((line) => line.includes('diff 被截断') && line.includes('src/mod_6.py')))
})

test('coverageWarnings reports truncation even when every file was included', () => {
  const warnings = coverageWarnings({
    fileCount: 11,
    reviewedFiles: 11,
    truncatedDiffs: [{ path: 'src/big.py', shownChars: 100, originalChars: 200, limit: 'total' }],
  })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /有 1 个文件的 diff 被截断/)
  assert.match(warnings[0], /src\/big\.py/)
})


test('autoBudgetSettings derives per-call budgets from the model context window', () => {
  const defaults = normalizeSettings({})
  assert.deepEqual(defaults.budgetOverrides, {
    maxTotalDiffChars: false,
    maxDiffCharsPerFile: false,
    maxTotalFileContextChars: false,
    maxFileContextChars: false,
    maxProjectContextChars: false,
  })

  // 1M-token window: much larger than the static fallbacks, capped at 400k/120k.
  const big = autoBudgetSettings(defaults, { contextWindow: 1_000_000, systemPrompt: '' })
  assert.equal(big.maxTotalDiffChars, 400_000)
  assert.equal(big.maxDiffCharsPerFile, 120_000)
  assert.equal(big.maxTotalFileContextChars, 120_000)
  assert.equal(big.maxFileContextChars, 60_000)
  assert.equal(big.maxProjectContextChars, 60_000)

  // 128k-token window: deterministic from the window (no prompt tokens here).
  const medium = autoBudgetSettings(defaults, { contextWindow: 128_000, systemPrompt: '' })
  assert.equal(medium.maxTotalDiffChars, 106_240)
  assert.equal(medium.maxDiffCharsPerFile, 53_120)
  assert.equal(medium.maxTotalFileContextChars, 42_496)
  assert.equal(medium.maxFileContextChars, 21_248)

  // A pinned config field wins; the other fields still follow the window.
  const pinned = autoBudgetSettings(
    normalizeSettings({ maxTotalDiffChars: 60_000 }),
    { contextWindow: 1_000_000, systemPrompt: '' },
  )
  assert.equal(pinned.maxTotalDiffChars, 60_000)
  assert.equal(pinned.maxDiffCharsPerFile, 120_000)

  // Unknown window: keep the static fallbacks unchanged.
  assert.equal(autoBudgetSettings(defaults, { contextWindow: null }).maxTotalDiffChars, 120_000)
})

test('planReviewBatches packs all files into batches when the one-call budget is small', () => {
  const entries = files.map((file) => ({
    path: file.filename,
    additions: file.additions,
    deletions: file.deletions,
    diff: file.patch.diff,
    annotated: file.patch.diff.replace(/^\+/gm, '+ [L1] '),
    newFile: true,
    deleted: false,
    oldPath: file.filename,
  }))
  const auto = autoBudgetSettings(normalizeSettings({}), { contextWindow: 1_000_000, systemPrompt: '' })
  const one = planReviewBatches(entries, auto)
  assert.equal(one.needsBatching, false)
  assert.equal(one.batches.length, 1)
  assert.equal(one.batches[0].paths.length, 11)

  const small = planReviewBatches(entries, { maxTotalDiffChars: 60_000 })
  assert.equal(small.needsBatching, true)
  assert.ok(small.batches.length >= 2)
  const packed = small.batches.flatMap((batch) => batch.paths).sort()
  assert.deepEqual(packed, entries.map((entry) => entry.path).sort(), 'every file is in exactly one batch')
  for (const batch of small.batches) assert.ok(batch.cost <= small.budget, `batch cost ${batch.cost} fits ${small.budget}`)
})

test('buildReviewContext can build one batch with batch metadata', async () => {
  const context = await build(baseSettings, {
    rawFiles: files,
    onlyPaths: new Set([files[0].filename, files[1].filename]),
    batch: { index: 0, total: 3, filesTotal: 11, additionsTotal: 1130, deletionsTotal: 0 },
  })
  assert.equal(context.fileCount, 2)
  assert.equal(context.reviewedFiles, 2)
  assert.match(context.text, /本批变更规模：2 文件/)
  assert.match(context.text, /本 PR 共 11 个文件/)
  assert.match(context.text, /第 1 \/ 3 批/)
  assert.match(context.text, /本次展开 diff 的文件：2 \/ 2/)
})

test('mergeBatchResults dedupes findings across batches, sorts and caps them', () => {
  const mk = (path, line, severity, title) => ({
    id: `${path}:${line}`, category: '测试', title, severity, path, line,
    description: 'd', suggestion: 's', status: 'draft', questions: [],
  })
  const merged = mergeBatchResults([
    { summary: 'A', verified: ['v1', 'common'], findings: [mk('a.py', 2, 'P2', 'dup'), mk('a.py', 3, 'P3', 'low')] },
    { summary: 'A', verified: ['common', 'v2'], findings: [mk('a.py', 2, 'P2', 'dup'), mk('b.py', 1, 'P0', 'high')] },
  ], { maxFindings: 2 })
  assert.deepEqual(merged.findings.map((item) => item.title), ['high', 'dup'])
  assert.deepEqual(merged.verified, ['v1', 'common', 'v2'])
  assert.equal(merged.summary, 'A')
  assert.ok(merged.warnings.some((line) => line.includes('重复意见')))
  assert.ok(merged.warnings.some((line) => line.includes('超过上限 2')))
  assert.equal(estimateTokens('中文'), 2)
  assert.equal(estimateTokens('abcdef'), 2)
})
