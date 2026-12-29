import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import test from 'node:test'
import { runReview } from '../review.js'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gcr-batch-'))
const stateDir = path.join(root, 'state')
await fs.mkdir(path.join(stateDir, 'skills', 'review-skill', 'references'), { recursive: true })
await fs.writeFile(
  path.join(stateDir, 'skills', 'review-skill', 'SKILL.md'),
  '---\nname: review-skill\ndescription: Batch test skill\n---\n\n# Rules\n\nReport only new issues.\n',
  'utf8',
)
await fs.writeFile(path.join(stateDir, 'skills', 'review-skill', 'references', 'defect-patterns.md'), '# Defects\n', 'utf8')

const HEAD = 'a'.repeat(40)
const pull = {
  title: 'batch PR',
  body: '',
  state: 'open',
  user: { login: 'author' },
  base: { ref: 'master', sha: 'b'.repeat(40) },
  head: { ref: 'feature', sha: HEAD },
}

function makeFile(name, lines = 70) {
  const diff = `@@ -0,0 +1,${lines} @@\n` + Array.from({ length: lines }, (_, index) => `+${'x'.repeat(80)} ${index}`).join('\n')
  return { filename: name, additions: lines, deletions: 0, patch: { diff, new_file: true, new_path: name, old_path: name } }
}

const rawFiles = [makeFile('src/a.py'), makeFile('src/b.py'), makeFile('src/c.py')]
const filePaths = rawFiles.map((file) => file.filename)
const pathSet = new Set(filePaths)

function makeCtx(contextWindow = 200_000, failPath = null) {
  const state = { calls: 0 }
  const ctx = {
    get: () => undefined,
    llm: {
      async resolveModelInfo() {
        return { name: 'fake-model', context: { contextWindow }, defaultMaxTokens: 16_384 }
      },
      async *stream(options) {
        state.calls += 1
        const prompt = options.messages?.[0]?.content?.[0]?.text || ''
        if (failPath !== null && prompt.includes(failPath)) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom on batch', code: 'UPSTREAM' } } }
          return
        }
        const present = filePaths.filter((item) => prompt.includes(item))
        const findings = present.map((item) => ({
          category: '测试',
          title: `问题 ${item}`,
          severity: 'P2',
          path: item,
          line: 1,
          description: `描述 ${item}`,
          suggestion: `建议 ${item}`,
        }))
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ summary: `batch ${state.calls}`, findings, verified: [`verified ${state.calls}`] }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  return { ctx, state }
}

function makeClient() {
  return {
    async listFiles() { return rawFiles },
    async listComments() { return [] },
    async getContents(_owner, _name, item) { return pathSet.has(item) ? 'content line\n'.repeat(10) : null },
    async listDirectory() { return [] },
  }
}

const settings = {
  stateDir,
  reviewSkill: '',
  reviewSkillPreference: 'review-skill',
  provider: 'fake',
  model: 'fake-model',
  reasoningEffort: '',
  maxFindings: 10,
  maxDiffCharsPerFile: 40_000,
  maxTotalDiffChars: 20_000,
  maxFileContextChars: 20_000,
  maxTotalFileContextChars: 20_000,
  maxProjectContextChars: 18_000,
  projectSearchTerms: 6,
  maxContextFiles: 40,
  maxExistingComments: 60,
  maxReviewCalls: 8,
  reviewTimeoutMs: 10_000,
  questionTimeoutMs: 10_000,
  localRepoRoots: [],
  localRepos: {},
  budgetOverrides: {
    maxTotalDiffChars: true,
    maxDiffCharsPerFile: true,
    maxTotalFileContextChars: true,
    maxFileContextChars: true,
    maxProjectContextChars: true,
  },
}

function callRun(overrides = {}, contextWindow = 200_000, failPath = null) {
  const { ctx, state } = makeCtx(contextWindow, failPath)
  return {
    state,
    run: runReview({
      ctx,
      client: makeClient(),
      settings: { ...settings, ...overrides },
      owner: 'Ascend',
      name: 'fbgemm-ascend',
      number: 766,
      pull,
      signal: undefined,
      onProgress: () => {},
      lessons: [],
    }),
  }
}

test('an oversized PR is split into batches, each reviewed, then merged', async () => {
  const { state, run } = callRun()
  const result = await run
  assert.equal(state.calls, 2, 'the 3 files at ~6k annotated chars each need two calls under the 20k budget')
  assert.equal(result.batchMode, true)
  assert.equal(result.batches.length, 2)
  assert.equal(result.batches.reduce((sum, batch) => sum + batch.files.length, 0), 3)
  assert.equal(result.fileCount, 3)
  assert.equal(result.reviewedFiles, 3)
  assert.deepEqual(result.findings.map((finding) => finding.path).sort(), [...filePaths].sort())
  assert.ok(result.warnings.some((line) => line.includes('已分 2 批检视并合并结果')))
  assert.ok(result.summary.includes('batch 1'))
  assert.ok(result.summary.includes('batch 2'))
  assert.ok(result.verified.includes('verified 1'))
  assert.ok(result.verified.includes('verified 2'))
  assert.equal(result.capability.source, 'skill')
})

test('too many batches are refused before any model call', async () => {
  const { state, run } = callRun({ maxReviewCalls: 1 })
  await assert.rejects(() => run, (error) => error.code === 'too-many-batches' && /maxReviewCalls=1/.test(error.message))
  assert.equal(state.calls, 0)
})

test.after(async () => {
  await fs.rm(root, { recursive: true, force: true })
})


test('a large-window model reviews this PR in one call; a small-window model batches it automatically', async () => {
  // Remove the pinned budgets so autoBudgetSettings takes over.
  const pinned = { ...settings }
  delete pinned.budgetOverrides
  const auto = { ...pinned, budgetOverrides: undefined }
  const large = callRun(auto, 1_000_000)
  const largeResult = await large.run
  assert.equal(large.state.calls, 1)
  assert.equal(largeResult.batchMode, false)
  assert.equal(largeResult.reviewedFiles, 3)
  assert.equal(largeResult.findings.length, 3)

  // A different model id avoids the 60s capability cache shared with the large-window run.
  const small = callRun({ ...auto, model: 'fake-model-small' }, 32_000)
  const smallResult = await small.run
  assert.ok(small.state.calls >= 2, 'the 32k-window model needs multiple batches')
  assert.equal(smallResult.batchMode, true)
  assert.ok(smallResult.batches.length >= 2)
  assert.equal(smallResult.reviewedFiles, 3)
  assert.equal(smallResult.findings.length, 3)
})


test('a failing batch leaves the other batch findings in place and reports partial coverage', async () => {
  // With the 20k budget the plan is [a,b] then [c]; fail the second call.
  const { state, run } = callRun({}, 200_000, 'src/c.py')
  const result = await run
  assert.equal(state.calls, 2)
  assert.equal(result.batchMode, true)
  assert.ok(result.batches.some((batch) => batch.failed === true), 'the failed batch is recorded')
  assert.ok(result.warnings.some((line) => line.includes('第 2 批检视失败')))
  assert.ok(result.warnings.some((line) => line.includes('只展开了其中')), 'merged coverage warns about the failed batch files')
  assert.ok(result.omitted.some((line) => line.includes('第 2 批检视失败')))
  assert.equal(result.reviewedFiles, 2)
  assert.equal(result.fileCount, 3)
  assert.deepEqual(result.findings.map((finding) => finding.path).sort(), ['src/a.py', 'src/b.py'])
})
