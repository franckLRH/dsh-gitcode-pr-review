import assert from 'node:assert/strict'
import test from 'node:test'
import { buildReviewContext, coverageWarnings } from '../review.js'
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

async function build(settings) {
  return buildReviewContext({
    client: fakeClient(),
    settings,
    owner: 'Ascend',
    name: 'fbgemm-ascend',
    number: 766,
    pull,
    signal: undefined,
    onProgress: () => {},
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
