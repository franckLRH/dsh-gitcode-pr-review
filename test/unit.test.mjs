import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import test from 'node:test'
import {
  CATEGORIES,
  findDuplicateMatches,
  normalizeFindings,
  parsePatch,
  extractJson,
  snippetAround,
  toCommentBody,
  validateComment,
} from '../review.js'
import { callModel, isContextLengthError, resolveSelection } from '../model.js'
import { applyListQuery, listDateBounds, normalizeListQuery } from '../listing.js'
import { computeStats } from '../stats.js'

test('parsePatch tracks added new-side lines and annotates them', () => {
  const parsed = parsePatch('@@ -10,3 +10,4 @@\n context\n-removed\n+added one\n+added two\n')
  assert.deepEqual([...parsed.addedLines], [11, 12])
  assert.deepEqual([...parsed.newLines], [10, 11, 12])
  assert.match(parsed.annotated, /\+ \[L11\] added one/)
  assert.match(parsed.annotated, /\+ \[L12\] added two/)
  assert.ok(parsed.annotated.includes('+ [L11] added one\n+ [L12] added two'), 'lines stay on separate lines')
})

test('parsePatch ignores file headers and handles a created file', () => {
  const parsed = parsePatch('diff --git a/x b/x\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,2 @@\n+one\n+two\n')
  assert.deepEqual([...parsed.addedLines], [1, 2])
})

test('validateComment accepts generated plain-text bodies and rejects format drift', () => {
  const body = '【输入校验 / 边界】示例标题\n\n问题描述：示例描述。\n\n建议：示例建议。'
  assert.deepEqual(validateComment(body, 'src/a.py', 2), [])
  const withBacktick = '【输入校验 / 边界】示例标题\n\n问题描述：`x` 为空。\n\n建议：补充校验。'
  assert.ok(validateComment(withBacktick, 'src/a.py', 2).some((item) => item.includes('反引号')))
  const wrongCategory = '【不存在的分类】标题\n\n问题描述：描述。\n\n建议：建议。'
  assert.ok(validateComment(wrongCategory, 'src/a.py', 2).some((item) => item.includes('22 类')))
  assert.ok(validateComment(body, 'src/a.py', 0).some((item) => item.includes('position')))
})

test('normalizeFindings accepts an added-line finding and drops unsafe anchors', () => {
  const changedFiles = [{
    path: 'src/a.py',
    oldPath: 'src/old.py',
    addedLines: new Set([2]),
    newLines: new Set([1, 2]),
  }]
  const result = normalizeFindings([
    {
      category: '输入校验 / 边界',
      title: '没有校验空输入',
      severity: 'p2',
      path: 'src/a.py',
      line: '2',
      description: '问题描述：缺少空输入校验。',
      suggestion: '建议：补充校验。',
    },
    {
      category: '输入校验 / 边界',
      title: '锚点不是新增行',
      severity: 'P2',
      path: 'src/a.py',
      line: 1,
      description: '问题描述：描述。',
      suggestion: '建议：建议。',
    },
    {
      category: '乱写的分类',
      title: '分类不合法',
      severity: 'P2',
      path: 'src/a.py',
      line: 2,
      description: '问题描述：描述。',
      suggestion: '建议：建议。',
    },
  ], { changedFiles, maxFindings: 15, repo: 'Ascend/ops-rec' })
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].severity, 'P2')
  assert.equal(result.findings[0].line, 2)
  assert.equal(result.warnings.length, 2)
  assert.ok(result.warnings.some((item) => item.includes('不是新增行')))
  assert.ok(result.warnings.some((item) => item.includes('22 类')))
})

test('normalizeFindings maps an old path and skips an existing comment topic', () => {
  const changedFiles = [{
    path: 'src/a.py',
    oldPath: 'src/old.py',
    addedLines: new Set([2]),
    newLines: new Set([2]),
  }]
  const finding = {
    category: '输入校验 / 边界',
    title: '没有校验空输入',
    severity: 'P1',
    path: 'src/old.py',
    line: 2,
    description: '问题描述：缺少空输入校验。',
    suggestion: '建议：补充校验。',
  }
  const mapped = normalizeFindings([finding], { changedFiles, maxFindings: 15 })
  assert.equal(mapped.findings.length, 1)
  assert.equal(mapped.findings[0].path, 'src/a.py')
  assert.match(mapped.findings[0].anchorNote, /旧路径/)

  const existing = [{
    id: 7,
    path: 'src/a.py',
    line: 2,
    body: '【输入校验 / 边界】没有校验空输入',
    resolved: false,
  }]
  const deduped = normalizeFindings([finding], { changedFiles, maxFindings: 15, existing })
  assert.equal(deduped.findings.length, 0)
  assert.ok(deduped.warnings.some((item) => item.includes('已有行内评论')))
})

test('toCommentBody produces a valid plain-text comment', () => {
  const body = toCommentBody({
    category: CATEGORIES[2],
    title: '标题',
    description: '问题描述：描述。',
    suggestion: '建议：建议。',
  })
  assert.match(body, /^【输入校验 \/ 边界】标题/)
  assert.deepEqual(validateComment(body, 'src/a.py', 2), [])
})

test('findDuplicateMatches separates exact-body and same-anchor matches', () => {
  const existing = [
    { id: 1, path: 'src/a.py', line: 2, body: 'same body', resolved: false },
    { id: 2, path: 'src/a.py', line: 2, body: 'another body', resolved: true },
    { id: 3, path: 'src/b.py', line: 2, body: 'same body', resolved: false },
  ]
  const matches = findDuplicateMatches(existing, { body: 'same body', path: 'src/a.py', position: 2 })
  assert.equal(matches.filter((item) => item.reason === 'exact-body').length, 2)
  assert.equal(matches.filter((item) => item.reason === 'same-anchor').length, 1)
})

test('client module registers the main page and global sidebar entry', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) {
          loaded = definition
        },
      },
    },
    console,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-gitcode-pr-review')
  const fakeReact = {
    createElement: (...args) => args,
    useState: () => [],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: () => ({ current: null }),
  }
  const module = loaded.factory((name) => {
    assert.equal(name, 'react')
    return fakeReact
  })
  assert.equal(module.name, 'gitcode-pr-review')
  assert.deepEqual([...module.inject], ['slots', 'locale'])
  const registrations = []
  const dictionaries = []
  const fakeCtx = {
    effect: (fn) => fn(),
    locale: {
      bind: () => (key) => key,
      register: (ns, locale, values) => {
        dictionaries.push({ ns, locale, keys: Object.keys(values) })
        return () => {}
      },
    },
    slots: {
      inject: (_name, callback) => callback(),
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  module.apply(fakeCtx)
  assert.equal(dictionaries.length, 2)
  assert.deepEqual(
    [...dictionaries.find((item) => item.locale === 'en').keys].sort(),
    [...dictionaries.find((item) => item.locale === 'zh').keys].sort(),
    'English and Chinese dictionaries expose the same keys',
  )
  assert.ok(registrations.some((item) => item.options.name === 'main' && item.options.key === 'gitcode-pr-review'))
  assert.ok(registrations.some((item) => item.options.name === 'sidebar.panellist' && item.options.id === 'gitcode-pr-review'))
})

test('model selection prefers explicit config and otherwise uses the default model', () => {
  const service = { currentSelection: () => ({ provider: 'default-provider', model: 'default-model', reasoningEffort: 'medium' }) }
  const ctx = { get: (name) => (name === 'agentDefaultModel' ? service : undefined) }
  assert.deepEqual(
    resolveSelection(ctx, { provider: 'explicit', model: 'explicit-model' }),
    { provider: 'explicit', model: 'explicit-model', reasoningEffort: undefined, source: 'plugin' },
  )
  assert.deepEqual(
    resolveSelection(ctx, { provider: '', model: '' }),
    { provider: 'default-provider', model: 'default-model', reasoningEffort: 'medium', source: 'default' },
  )
  assert.throws(() => resolveSelection({ get: () => undefined }, { provider: '', model: '' }), /没有可用模型/)
})

test('callModel pins the selection and retries without an unsupported effort', async () => {
  let calls = 0
  const seen = []
  const ctx = {
    get: (name) => (name === 'agentDefaultModel'
      ? { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      : undefined),
    llm: {
      async *stream(options) {
        calls += 1
        seen.push(options)
        if (calls === 1) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'unsupported reasoning effort' } } }
          return
        }
        yield { type: 'text-delta', index: 0, text: 'hello' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const result = await callModel(ctx, {
    provider: '',
    model: '',
    reasoningEffort: 'high',
    maxTokens: 1000,
    reviewTimeoutMs: 5000,
  }, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    maxTokens: 100,
  })
  assert.equal(result.text, 'hello')
  assert.equal(calls, 2)
  assert.equal(seen[0].reasoningEffort, 'high')
  assert.equal(seen[1].reasoningEffort, undefined)
  assert.equal(seen[0].provider, 'p')
  assert.equal(seen[0].model, 'm')
})

test('callModel drops an effort the model cannot take and sends no cap by default', async () => {
  const seen = []
  const ctx = {
    get: (name) => (name === 'agentDefaultModel'
      ? { currentSelection: () => ({ provider: 'cap-provider', model: 'cap-model', reasoningEffort: 'high' }) }
      : undefined),
    llm: {
      async resolveModelInfo() {
        return {
          provider: 'cap-provider',
          id: 'cap-model',
          name: 'Cap model',
          context: { contextWindow: 200_000 },
          reasoning: { efforts: [{ id: 'off' }], defaultEffort: 'off' },
        }
      },
      async *stream(options) {
        seen.push(options)
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const result = await callModel(ctx, { provider: '', model: '', reasoningEffort: '', reviewTimeoutMs: 5000 }, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })
  assert.equal(result.text, 'ok')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].reasoningEffort, undefined)
  assert.equal(seen[0].maxTokens, undefined)
  assert.equal(result.model.contextWindow, 200_000)
  assert.equal(result.model.effort, null)
  assert.equal(result.model.source, 'default')

  const capped = await callModel(ctx, {
    provider: 'cap-provider',
    model: 'cap-model',
    reasoningEffort: 'off',
    maxTokens: 50_000,
    reviewTimeoutMs: 5000,
  }, { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 3000 })
  assert.equal(capped.model.maxTokens, 3000)
  assert.equal(seen[1].maxTokens, 3000)
  assert.equal(seen[1].reasoningEffort, 'off')
})

test('isContextLengthError recognizes the usual upstream wordings', () => {
  assert.equal(isContextLengthError({ message: '模型请求失败：This model\'s maximum context length is 65536 tokens' }), true)
  assert.equal(isContextLengthError({ detail: 'prompt is too long', message: '模型请求失败：prompt is too long' }), true)
  assert.equal(isContextLengthError({ message: '模型请求失败：401 Unauthorized' }), false)
})

test('extractJson recovers the review object from prose, fences and bare arrays', () => {
  const review = { summary: 's', findings: [{ category: '测试', title: 't', nested: { a: 1 } }], verified: [] }
  assert.deepEqual(extractJson(JSON.stringify(review)), review)
  assert.deepEqual(extractJson('```json\n' + JSON.stringify(review) + '\n```'), review)
  const prose = `先看 {x} 和 {y}。\n结论如下：\n${JSON.stringify(review)}\n以上。`
  assert.deepEqual(extractJson(prose), review)
  assert.deepEqual(extractJson(JSON.stringify(review.findings)), { findings: review.findings })
  assert.equal(extractJson('no json here'), null)
})

test('snippetAround marks the anchor line and keeps neighbours', () => {
  const text = 'a\nb\nc\nd\ne'
  assert.equal(snippetAround(text, 3, 1), '2  | b\n3 >| c\n4  | d')
  assert.equal(snippetAround(text, 1, 1), '1 >| a\n2  | b')
  assert.equal(snippetAround(text, 9, 1), null)
})

test('list query filters by keyword and date range and sorts', () => {
  const prs = [
    { number: 1, title: 'Fix kernel tiling', author: 'alice', updatedAt: '2026-12-10T10:00:00+08:00', createdAt: '2026-12-01T10:00:00+08:00', additions: 10, deletions: 5, review: null },
    { number: 2, title: 'Add docs', author: 'bob', updatedAt: '2026-12-15T10:00:00+08:00', createdAt: '2026-12-12T10:00:00+08:00', additions: 2, deletions: 0, review: { findingsCount: 3 } },
    { number: 3, title: 'Kernel perf', author: 'carol', updatedAt: '2026-12-16T23:30:00+08:00', createdAt: '2026-12-16T09:00:00+08:00', additions: 100, deletions: 40, review: { findingsCount: 0 } },
  ]
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({})).map((item) => item.number), [3, 2, 1])
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({ sort: 'updated-asc' })).map((item) => item.number), [1, 2, 3])
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({ sort: 'number-asc' })).map((item) => item.number), [1, 2, 3])
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({ sort: 'lines-desc' })).map((item) => item.number), [3, 1, 2])
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({ sort: 'findings-desc' })).map((item) => item.number), [2, 3, 1])
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({ q: 'kernel' })).map((item) => item.number), [3, 1])
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({ q: '#2' })).map((item) => item.number), [2])
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({ q: 'BOB' })).map((item) => item.number), [2])
  assert.deepEqual(
    applyListQuery(prs, normalizeListQuery({ field: 'updated', from: '2026-12-15', to: '2026-12-16' })).map((item) => item.number),
    [3, 2],
  )
  assert.deepEqual(
    applyListQuery(prs, normalizeListQuery({ field: 'created', from: '2026-12-12', to: '2026-12-12' })).map((item) => item.number),
    [2],
  )
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({ from: '2026-02-31' })).map((item) => item.number), [3, 2, 1])
  assert.deepEqual(applyListQuery(prs, normalizeListQuery({ q: 'nothing' })), [])
  assert.equal(prs.length, 3, 'the input is not modified')
  const mixed = [
    { number: 10, title: 'merged old', state: 'merged', updatedAt: '2026-12-16T10:00:00+08:00', createdAt: '2026-12-10T10:00:00+08:00' },
    { number: 11, title: 'open older', state: 'open', updatedAt: '2026-12-15T10:00:00+08:00', createdAt: '2026-12-11T10:00:00+08:00' },
    { number: 12, title: 'closed', state: 'closed', updatedAt: '2026-12-17T10:00:00+08:00', createdAt: '2026-12-17T10:00:00+08:00' },
    { number: 13, title: 'open newer', state: 'open', updatedAt: '2026-12-17T10:00:00+08:00', createdAt: '2026-12-16T10:00:00+08:00' },
    { number: 14, title: 'merged new', state: 'merged', updatedAt: '2026-12-17T11:00:00+08:00', createdAt: '2026-12-12T10:00:00+08:00' },
  ]
  // The default order is PR number high to low.
  assert.deepEqual(applyListQuery(mixed, normalizeListQuery({})).map((item) => item.number), [14, 13, 12, 11, 10])
  assert.equal(normalizeListQuery({}).sort, 'number-desc', 'the default sort is PR number descending')
  assert.equal(normalizeListQuery({}).field, 'created', 'the default date field is creation time')
  // Open first stays available: open, then closed, then merged, newest created first.
  assert.deepEqual(applyListQuery(mixed, normalizeListQuery({ sort: 'open-first' })).map((item) => item.number), [13, 11, 12, 14, 10])

  // Local-day bounds become ISO instants for the GitCode date filter.
  const bounds = listDateBounds({ field: 'created', from: '2026-12-17', to: '2026-12-18' })
  assert.equal(bounds.field, 'created')
  assert.equal(bounds.after, new Date(2026, 11, 17, 0, 0, 0, 0).toISOString())
  assert.equal(bounds.before, new Date(2026, 11, 18, 23, 59, 59, 999).toISOString())
  assert.deepEqual(listDateBounds({}), { field: 'created', after: null, before: null })
  assert.deepEqual(applyListQuery(mixed, normalizeListQuery({ sort: 'updated-desc' })).map((item) => item.number), [14, 13, 12, 10, 11])
})

test('computeStats aggregates reviews, findings and failures', () => {
  const state = {
    reviews: {
      'a/b#1': {
        repo: 'a/b', additions: 10, deletions: 4, files: 2, durationMs: 30_000, reviewedAt: '2026-12-16T10:00:00.000Z',
        findings: [
          { severity: 'P1', category: '安全', status: 'published', questions: [{}, {}] },
          { severity: 'P2', category: '测试', status: 'draft', questions: [] },
        ],
      },
      'a/b#2': {
        repo: 'a/b', additions: 1, deletions: 0, files: 1, durationMs: 10_000, reviewedAt: '2026-12-17T10:00:00.000Z',
        findings: [],
      },
      'c/d#7': {
        repo: 'c/d', additions: 0, deletions: 0, files: 0, durationMs: 0, reviewedAt: '2026-12-15T10:00:00.000Z',
        findings: [{ severity: 'P3', category: '文档 / 注释', status: 'published' }],
      },
      broken: null,
    },
    failures: [{ at: 'x' }],
  }
  const stats = computeStats(state)
  assert.equal(stats.reviewedPrs, 3)
  assert.equal(stats.repos, 2)
  assert.equal(stats.files, 3)
  assert.equal(stats.additions, 11)
  assert.equal(stats.deletions, 4)
  assert.equal(stats.lines, 15)
  assert.equal(stats.findings, 3)
  assert.equal(stats.published, 2)
  assert.equal(stats.draft, 1)
  assert.equal(stats.questions, 2)
  assert.equal(stats.durationMs, 40_000)
  assert.equal(stats.failures, 1)
  assert.equal(stats.lastReviewedAt, '2026-12-17T10:00:00.000Z')
  assert.deepEqual(stats.severity.map((entry) => [entry.label, entry.value]), [['P0', 0], ['P1', 1], ['P2', 1], ['P3', 1]])
  assert.equal(stats.highSeverity, 1)
  assert.deepEqual(stats.categories, [{ name: '安全', value: 1 }, { name: '文档 / 注释', value: 1 }, { name: '测试', value: 1 }])
  // Records without reviewed-line figures fall back to the pull request totals.
  assert.deepEqual(stats.repoList, [{ name: 'a/b', value: 2, lines: 15 }, { name: 'c/d', value: 1, lines: 0 }])
  assert.equal(stats.cleanPrs, 2, 'only the PR with a P1 counts as not clean')
  const rejectedStats = computeStats({
    reviews: {
      'r#1': {
        findings: [
          { severity: 'P2', category: '测试', status: 'rejected' },
          { severity: 'P1', category: '安全', status: 'draft' },
        ],
      },
    },
  })
  assert.equal(rejectedStats.findings, 1, 'rejected findings are not counted as findings')
  assert.equal(rejectedStats.rejected, 1)
  assert.equal(rejectedStats.highSeverity, 1)
  assert.deepEqual(rejectedStats.categories, [{ name: '安全', value: 1 }])
  assert.equal(stats.cleanRate, 67)
  assert.equal(stats.publishedRate, 67)
  assert.equal(stats.highRate, 33)
  assert.equal(stats.hours.length, 24)
  assert.equal(stats.hours.reduce((sum, bin) => sum + bin.value, 0), 3)
  assert.deepEqual(stats.days, [{ label: '2026-12-15', value: 1 }, { label: '2026-12-16', value: 1 }, { label: '2026-12-17', value: 1 }])
  const empty = computeStats(null)
  assert.equal(empty.reviewedPrs, 0)
  assert.equal(empty.severity.length, 4)
  assert.deepEqual(empty.categories, [])
  assert.equal(empty.hours.length, 24)
})

test('the page renders with data in every pane without throwing', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  // A hook-correct React stand-in: hooks keep their slots across passes, state
  // setters mark the tree dirty, effects are collected and flushed.
  const effects = []
  const created = []
  let slots = []
  let index = 0
  const refKind = 'ref'
  let owner = 'root'
  const take = (kind, init) => {
    const i = index++
    // Slots are keyed by component instance and position, because several
    // components share this table during one render pass.
    const key = `${owner}|${i}`
    if (!(key in slots)) slots[key] = { kind, value: typeof init === 'function' ? init() : init }
    const slot = slots[key]
    if (slot.kind !== kind) throw new Error(`hook order changed in ${owner} at slot ${i}: ${slot.kind} -> ${kind}`)
    return slot
  }
  let dirty = false
  const React = {
    createElement: (type, props, ...children) => {
      const node = { type, props: props || {}, children: children.flat(Infinity) }
      created.push(node)
      return node
    },
    Fragment: Symbol('Fragment'),
    useState: (init) => {
      const slot = take('state', init)
      return [slot.value, (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) { slot.value = value; dirty = true }
      }]
    },
    useRef: (init) => {
      const slot = take(refKind, null)
      if (slot.ref === undefined) slot.ref = { current: init }
      return slot.ref
    },
    useCallback: (fn, deps) => {
      const i = index++
      const key = `${owner}|$${i}`
      const previous = slots[key]
      const changed = previous === undefined || previous.kind !== 'callback' || deps === undefined || previous.deps === undefined ||
        deps.length !== previous.deps.length || deps.some((value, j) => !Object.is(value, previous.deps[j]))
      if (changed) slots[key] = { kind: 'callback', value: fn, deps }
      return slots[key].value
    },
    useMemo: (factory, deps) => {
      const i = index++
      const key = `${owner}|$${i}`
      const previous = slots[key]
      const changed = previous === undefined || previous.kind !== 'memo' || deps === undefined || previous.deps === undefined ||
        deps.length !== previous.deps.length || deps.some((value, j) => !Object.is(value, previous.deps[j]))
      if (changed) slots[key] = { kind: 'memo', value: factory(), deps }
      return slots[key].value
    },
    useEffect: (fn, deps) => {
      const i = index++
      effects.push({ key: `${owner}|${i}`, fn, deps })
    },
  }
  // Effects run when their dependency list changes, as in React, and the
  // cleanup of the previous run goes first.
  const committed = new Map()
  const flushEffects = () => {
    for (const { key, fn, deps } of effects.splice(0)) {
      const previous = committed.get(key)
      const changed = previous === undefined || deps === undefined || previous.deps === undefined ||
        deps.length !== previous.deps.length || deps.some((value, i) => !Object.is(value, previous.deps[i]))
      if (!changed) continue
      if (typeof previous?.cleanup === 'function') previous.cleanup()
      const cleanup = fn()
      committed.set(key, { deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
  }
  const unmount = () => {
    for (const entry of committed.values()) {
      if (typeof entry.cleanup === 'function') entry.cleanup()
    }
    committed.clear()
  }
  const visited = []
  const render = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(render); return }
    if (node.type === React.Fragment) { render(node.children); return }
    if (typeof node.type === 'function') {
      const previousOwner = owner
      owner = node.type.name || 'anonymous'
      index = 0
      render(node.type({ ...node.props, children: node.children }))
      owner = previousOwner
      return
    }
    // Host element: the order of these visits is the DOM order.
    if (typeof node.props?.className === 'string') visited.push(node.props.className)
    for (const [key, value] of Object.entries(node.props)) {
      if (key !== 'children' && key !== 'style' && value !== undefined && typeof value === 'object' && !key.startsWith('aria')) {
        // Prop values must be plain data; a function component leaking a node here
        // would be a React "objects are not valid as a child" error at runtime.
      }
    }
    render(node.children)
  }

  const record = {
    repo: 'Ascend/ops-rec', number: 7, title: 'Example', webUrl: 'https://gitcode.com/Ascend/ops-rec/pull/7', author: 'alice',
    state: 'open', headSha: 'b'.repeat(40), reviewedAt: '2026-12-17T10:00:00.000Z', model: 'huoshan/MiniMax-M4',
    summary: 'ok', verified: ['checked'], warnings: [], omitted: [], files: 2, reviewedFiles: 2, durationMs: 1000,
    batches: [{ index: 0, files: ['a/b.py'], reviewedFiles: 1, truncatedDiffs: 0, contextChars: 1200, scale: 1 }, { index: 1, files: ['a/c.py'], reviewedFiles: 1, truncatedDiffs: 0, contextChars: 900, scale: 1 }],
    batchMode: true,
    findings: [
      { id: 'f1', category: '测试', severity: 'P1', title: 'High', path: 'a/b.py', line: 3, description: 'd', suggestion: 's', status: 'draft', questions: [{ id: 'q', question: 'why', answer: 'because' }], snippet: '3 >| x' },
      { id: 'f2', category: '测试', severity: 'P3', title: 'Low', path: 'a/c.py', line: 4, description: 'd', suggestion: 's', status: 'published', questions: [] },
    ],
  }
  const prs = [1, 2, 7].map((number) => ({
    number, title: `PR ${number}`, author: 'bob', updatedAt: '2026-12-17T10:00:00+08:00', createdAt: '2026-12-16T10:00:00+08:00',
    additions: 10, deletions: 2, headSha: 'a'.repeat(40),
    state: number === 2 ? 'merged' : 'open',
    read: number === 2,
    lgtm: number === 2 ? { at: '2026-12-22T02:00:00.000Z', commentId: '77', headSha: 'a'.repeat(40), status: 'posted' } : null,
    review: number === 7 ? { findingsCount: 2, publishedCount: 1, highCount: 1, stale: false } : null,
  }))
  const settingsPosts = []
  const skillPosts = []
  const commandPosts = []
  const lgtmPosts = []
  const reviewPosts = []
  const fetch = async (url, init) => {
    if (url.includes('/command') && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}')
      commandPosts.push(body)
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, intent: body.text.includes('加分') ? 'lgtm' : 'review', repo: 'Ascend/ops-rec', numbers: [7, 8] }) }
    }
    if (url.includes('/lgtm') && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}')
      lgtmPosts.push(body)
      const results = body.numbers.map((number, i) => (i === 0
        ? { number, status: 'posted', commentId: '501' }
        : { number, status: 'skipped', reason: 'PR 已合入' }))
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, repo: body.repo, results }) }
    }
    if (url.endsWith('/review') && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}')
      reviewPosts.push(body)
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, started: body.numbers, skipped: [], jobs: [] }) }
    }
    if (url.includes('/skills/import') && init?.method === 'POST') {
      skillPosts.push({ kind: 'import', body: JSON.parse(init.body || '{}') })
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, cancelled: false, imported: [{ name: 'extra-skill', description: '额外 Skill', replaced: false }], errors: [], reviewSkillPreference: 'extra-skill', libraryRoot: '/tmp/x/skills' }) }
    }
    if (url.includes('/skills/remove') && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}')
      skillPosts.push({ kind: 'remove', body })
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, removed: body.name, reviewSkillPreference: '', capability: { source: 'skill', requested: 'review-skill', name: 'review-skill', references: [], fallbackReason: null, libraryRoot: '/tmp/x/skills' } }) }
    }
    if (url.includes('/review-skill') && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}')
      skillPosts.push({ kind: 'review-skill', body })
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, reviewSkill: body.reviewSkill, capability: { source: 'skill', requested: body.reviewSkill, name: body.reviewSkill, path: '/tmp/x/skills/' + body.reviewSkill + '/SKILL.md', references: [], fallbackReason: null, libraryRoot: '/tmp/x/skills' } }) }
    }
    if (url.includes('/settings') && init?.method === 'POST') {
      const body = JSON.parse(init.body || '{}')
      settingsPosts.push(body)
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, ...body, reloaded: true }) }
    }
    const data = url.includes('/stats')
      ? { ok: true, stats: computeStats({ reviews: { 'Ascend/ops-rec#7': record }, failures: [{}] }), activity: [{ repo: 'Ascend/ops-rec', number: 7, title: 'Example', reviewedAt: record.reviewedAt, model: record.model, findings: 2, published: 1, high: 1, durationMs: 1000 }] }
      : url.includes('/review?')
        ? { ok: true, record }
        : url.includes('/models')
          ? { ok: true, groups: [{ id: 'huoshan', name: '公司-蓝区', models: [{ id: 'MiniMax-M4', name: 'MiniMax-M4' }] }], failures: [], default: { provider: 'huoshan', model: 'MiniMax-M4' }, preference: null }
          : url.includes('/read')
            ? { ok: true, read: true, numbers: [1], readFor: { 1: true }, at: '2026-12-18T00:00:00.000Z' }
            : url.includes('/prs')
              ? {
                ok: true,
                total: 3,
                jobs: [],
                prs: prs.map((item) => {
                  const approved = new Set(lgtmPosts.flatMap((post) => (Array.isArray(post.numbers) ? post.numbers : [])))
                  if (item.lgtm !== null && item.lgtm !== undefined) return item
                  return approved.has(item.number) ? { ...item, lgtm: { at: '2026-12-22T04:00:00.000Z', commentId: '501', headSha: item.headSha, status: 'posted' } } : item
                }),
              }
              : { ok: true, repos: ['Ascend/ops-rec', 'Ascend/fbgemm-ascend', 'Ascend/RecSDK'], token: { present: true, source: 'env' }, model: { provider: 'huoshan', model: 'MiniMax-M4', source: 'default', contextWindow: 1000000 }, stateDir: '/tmp/x', canSaveRepos: true, reviewSkill: '', reviewSkillPreference: '', capability: { source: 'skill', requested: 'review-skill', name: 'review-skill', path: '/tmp/x/skills/review-skill/SKILL.md', references: [], fallbackReason: null, libraryRoot: '/tmp/x/skills' }, skills: { root: '/tmp/x/skills', items: [{ name: 'review-skill', description: '测试 Skill', path: '/tmp/x/skills/review-skill/SKILL.md' }, { name: 'extra-skill', description: '额外 Skill', path: '/tmp/x/skills/extra-skill/SKILL.md' }], error: null } }
    return { ok: true, status: 200, text: async () => JSON.stringify(data) }
  }
  const windowObject = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, matchMedia: () => ({ matches: false }), innerWidth: 1400, innerHeight: 900 }
  const document = { addEventListener() {}, removeEventListener() {}, activeElement: null }
  const localStorage = { getItem: () => null, setItem() {} }
  let loaded = null
  vm.runInNewContext(source, {
    window: { ...windowObject, __ModuleLoader__: { load(definition) { loaded = definition } } },
    document, localStorage, fetch, console, URLSearchParams,
  }, { filename: 'client.js' })
  const module = loaded.factory((name) => (name === 'react' ? React : (() => { throw new Error(`unexpected require ${name}`) })()))
  let Page = null
  module.apply({
    effect: (fn) => fn(),
    locale: { bind: () => (key, params) => key + (params ? JSON.stringify(params) : ''), register: () => () => {} },
    slots: { inject: (_name, cb) => cb(), register: (options, component) => { if (options.name === 'main') Page = component; return () => {} } },
  })
  assert.equal(typeof Page, 'function')
  const translate = (key, params) => key + (params ? JSON.stringify(params) : '')
  // Render, flush the effects (which start fetches), then let the fetch
  // handlers update state before the next pass; stop once nothing changes.
  const settle = async () => {
    for (let round = 0; round < 10; round += 1) {
      dirty = false
      effects.length = 0
      index = 0
      created.length = 0
      render(React.createElement(Page, { t: translate }))
      flushEffects()
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!dirty && round > 0) break
    }
  }
  await settle()
  const rows = created.filter((node) => node.props?.className === 'gcr-pr-main')
  assert.ok(rows.length > 0, 'the pull request list rendered with data')

  // Select a pull request so all three panes exist, then check their order.
  rows.at(-1).props.onClick()
  await settle()
  assert.ok(created.some((node) => node.props?.className === 'gcr-layout'), 'the workspace rendered')
  assert.ok(created.some((node) => node.props?.className === 'gcr-detail-meta' && JSON.stringify(node.children).includes('detail.batches')), 'batch count appears in the detail meta')
  assert.ok(created.some((node) => node.props?.className === 'gcr-details' && JSON.stringify(node.children).includes('review.batchTitle')), 'batch coverage details rendered')
  visited.length = 0
  index = 0
  created.length = 0
  render(React.createElement(Page, { t: translate }))
  assert.deepEqual(
    visited.filter((name) => /gcr-(pane|splitter)--/.test(name)).map((name) => name.split(' ')[1]),
    ['gcr-pane--list', 'gcr-splitter--list', 'gcr-pane--findings', 'gcr-splitter--findings', 'gcr-pane--detail'],
  )

  // --- pull request list: state fill attributes, read markers and multi-select filters
  const rowNodes = () => created.filter((node) => typeof node.props?.className === 'string' && node.props.className.startsWith('gcr-pr-row'))
  const rowState = () => rowNodes().map((node) => [node.props['data-state'], node.props['data-read']])
  const clickFilter = async (key) => {
    // The PR pane comes before the findings pane, whose own chip is also
    // labelled "All", so take the first match.
    const button = created.find((node) => node.props?.onClick !== undefined && node.children?.includes(key))
    assert.ok(button, `filter ${key} rendered`)
    button.props.onClick()
    await settle()
  }
  assert.deepEqual(rowState(), [['open', 'false'], ['merged', 'true'], ['open', 'false']])
  const metaTexts = created.filter((node) => node.props?.className === 'gcr-pr-meta').map((node) => node.children.flat(Infinity).join(''))
  assert.ok(metaTexts.every((text) => text.includes('2026-12-16')), 'rows show the creation time')
  assert.ok(metaTexts.every((text) => !text.includes('2026-12-17')), 'rows no longer show the updated time')
  assert.equal(rowNodes().filter((node) => node.props['data-lgtm'] === 'true').length, 1, 'only the /lgtm-sent row carries the marker')
  assert.ok(created.some((node) => node.props?.className === 'gcr-lgtm-badge' && JSON.stringify(node.children).includes('row.lgtm')), 'the LGTM badge is rendered as text, not only colour')
  assert.equal(rowNodes().find((node) => node.props['data-lgtm'] === 'true').props['data-state'], 'merged', 'the state colour is kept alongside the LGTM rail')


  await clickFilter('prs.filter.merged')
  assert.deepEqual(rowState(), [['merged', 'true']], 'merged tag narrows the list')
  await clickFilter('prs.filter.read')
  assert.deepEqual(rowState(), [['merged', 'true']], 'tags from different groups combine (merged AND read)')
  await clickFilter('prs.filter.unread')
  assert.deepEqual(rowState(), [['merged', 'true']], 'read and unread in one group match either')
  await clickFilter('prs.filter.read')
  assert.deepEqual(rowState(), [], 'only unread merged pull requests remain')
  await clickFilter('prs.filter.open')
  assert.deepEqual(rowState(), [['open', 'false'], ['open', 'false']], 'open OR merged adds the open ones back')
  await clickFilter('pane.all')
  assert.deepEqual(rowState(), [['open', 'false'], ['merged', 'true'], ['open', 'false']], 'All clears every tag')
  await clickFilter('prs.filter.lgtm')
  assert.deepEqual(rowState(), [['merged', 'true']], 'the LGTM filter shows only pull requests already approved by this account')
  await clickFilter('pane.all')

  // Select all picks every visible pull request, and Clear empties the selection.
  const selectAll = created.find((node) => node.props?.['aria-label'] === 'prs.selectAll')
  assert.ok(selectAll, 'select-all checkbox is always rendered')
  selectAll.props.onChange({ target: { checked: true } })
  await settle()
  assert.deepEqual(
    created.filter((node) => node.props?.className === 'gcr-pr-check').map((node) => node.props.checked),
    [true, true, true],
    'select all checks every shown row, not just the first 100',
  )
  const clearButton = created.find((node) => node.props?.onClick !== undefined && node.children?.includes('prs.clearSelection'))
  assert.ok(clearButton, 'a Clear button appears while something is selected')
  clearButton.props.onClick()
  await settle()
  assert.deepEqual(
    created.filter((node) => node.props?.className === 'gcr-pr-check').map((node) => node.props.checked),
    [false, false, false],
    'Clear empties the selection',
  )
  assert.equal(created.some((node) => node.children?.includes('prs.clearSelection')), false)

  // Marking the selected unread pull request read: the row shows the marker and
  // the button flips to Mark unread.
  const checkboxes = created.filter((node) => node.props?.className === 'gcr-pr-check')
  assert.equal(checkboxes.length, 3)
  assert.equal(checkboxes.some((node) => node.props.disabled === true), false, 'merged rows can be selected for read marking')
  checkboxes[0].props.onChange({ target: { checked: true } })
  await settle()
  const markButton = created.filter((node) => node.props?.onClick !== undefined && node.children?.some((child) => String(child).startsWith('prs.markRead'))).at(-1)
  assert.ok(markButton, 'mark read button rendered')
  assert.equal(markButton.props.disabled, false)
  markButton.props.onClick()
  await settle()
  assert.deepEqual(rowState(), [['open', 'true'], ['merged', 'true'], ['open', 'false']], 'the marked row is read')
  const unmarkButton = created.filter((node) => node.props?.onClick !== undefined && node.children?.some((child) => String(child).startsWith('prs.markUnread'))).at(-1)
  assert.ok(unmarkButton, 'button switches to mark unread when every selected row is read')

  // The finding with a question shows a thread and an inline follow-up composer.
  assert.ok(created.some((node) => node.props?.className === 'gcr-qa gcr-qa--turn'), 'challenge thread renders turns')
  const followUpButton = created.find((node) => node.props?.onClick !== undefined && node.children?.some((child) => String(child).startsWith('finding.followUpSend')))
  assert.ok(followUpButton, 'follow-up composer is directly available under the thread')
  const rejectButton = created.find((node) => node.props?.onClick !== undefined && node.children?.includes('finding.reject'))
  assert.ok(rejectButton, 'reject button renders')
  rejectButton.props.onClick()
  await settle()
  assert.ok(created.some((node) => node.props?.className === 'gcr-finding-question gcr-reject-form'), 'reject form opens with a reason field')
  const rejectCancel = created.find((node) => node.props?.onClick !== undefined && node.children?.includes('finding.rejectCancel'))
  assert.ok(rejectCancel, 'reject form can be cancelled')
  rejectCancel.props.onClick()
  await settle()

  // Repository picker: a custom menu (not a native select), with the current
  // repository marked, closed again from the trigger.
  const repoTrigger = created.find((node) => node.props?.className === 'gcr-repo-trigger')
  assert.ok(repoTrigger, 'repository trigger rendered')
  assert.equal(repoTrigger.children[0].children[0], 'Ascend/ops-rec')
  repoTrigger.props.onClick()
  await settle()
  const repoMenu = created.find((node) => node.props?.className === 'gcr-repo-menu')
  assert.ok(repoMenu, 'repository menu opened')
  assert.equal(repoMenu.props.role, 'listbox')
  const repoOptions = created.filter((node) => node.props?.className === 'gcr-repo-option')
  assert.deepEqual(
    repoOptions.map((node) => [node.children.at(-1).children[0], node.props['data-selected']]),
    [['Ascend/ops-rec', 'true'], ['Ascend/fbgemm-ascend', 'false'], ['Ascend/RecSDK', 'false']],
  )
  created.find((node) => node.props?.className === 'gcr-repo-trigger').props.onClick()
  await settle()
  assert.equal(created.some((node) => node.props?.className === 'gcr-repo-menu'), false, 'clicking the trigger again closes the menu')

  // Header skill picker: lists the imported skills and saves the selection for the next review.
  const skillTrigger = created.find((node) => node.props?.className === 'gcr-skill-trigger')
  assert.ok(skillTrigger, 'header skill picker rendered')
  assert.equal(skillTrigger.props.disabled, false)
  assert.ok(JSON.stringify(skillTrigger.children).includes('review-skill'), 'the active skill is shown')
  skillTrigger.props.onClick()
  await settle()
  const skillMenu = created.find((node) => node.props?.className === 'gcr-skill-menu')
  assert.ok(skillMenu, 'skill menu opens')
  const extraOption = created.find((node) => node.props?.className === 'gcr-skill-option' && JSON.stringify(node.children).includes('extra-skill'))
  assert.ok(extraOption, 'second imported skill is offered')
  extraOption.props.onClick()
  await settle()
  assert.deepEqual(skillPosts.filter((item) => item.kind === 'review-skill').at(-1), { kind: 'review-skill', body: { reviewSkill: 'extra-skill' } })

  // --- 加分 button: appears left of 检视所选 when pull requests are checked
  const actionGroup = created.find((node) => node.props?.className === 'gcr-action-group')
  assert.ok(actionGroup, 'batch action group exists with a checked pull request')
  const groupText = JSON.stringify(actionGroup.children)
  assert.ok(groupText.includes('prs.lgtm'), 'batch 加分 button rendered')
  assert.ok(groupText.indexOf('prs.lgtm') < groupText.indexOf('prs.reviewSelected'), '加分 is left of 检视所选')
  const batchLgtm = created.find((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('prs.lgtm'))
  assert.ok(batchLgtm, 'batch 加分 button is clickable')
  assert.equal(batchLgtm.props.disabled, false)
  const detailLgtm = created.find((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('detail.lgtm'))
  assert.ok(detailLgtm, 'detail 加分 button rendered next to 检视此 PR')
  assert.equal(detailLgtm.props.disabled, false)
  const detailActions = created.find((node) => node.props?.className === 'gcr-detail-actions')
  assert.ok(detailActions, 'detail buttons share one row')
  const detailText = JSON.stringify(detailActions.children)
  const detailReviewIndex = Math.max(detailText.indexOf('detail.reviewThis'), detailText.indexOf('detail.reReview'))
  assert.ok(detailText.indexOf('detail.lgtm') < detailReviewIndex, 'detail 加分 is left of the review button')

  batchLgtm.props.onClick()
  await settle()
  const lgtmConfirmModal = created.find((node) => node.props?.role === 'dialog' && String(node.props?.['aria-label']).startsWith('lgtm.title'))
  assert.ok(lgtmConfirmModal, '加分 opens a confirmation dialog instead of posting immediately')
  assert.equal(lgtmPosts.length, 0, 'nothing is posted before confirmation')
  const confirmLgtm = created.find((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('lgtm.confirm'))
  assert.ok(confirmLgtm, 'confirm button rendered')
  confirmLgtm.props.onClick()
  await settle()
  assert.equal(lgtmPosts.length, 1)
  assert.equal(lgtmPosts[0].repo, 'Ascend/ops-rec')
  assert.equal(lgtmPosts[0].numbers.length, 1)
  assert.ok(created.some((node) => node.props?.className === 'gcr-lgtm-row' && node.props?.['data-status'] === 'posted'), 'posted result is shown')
  assert.equal(rowNodes().filter((node) => node.props['data-lgtm'] === 'true').length, 2, 'the approved row is marked after the list refreshes')
  const batchLgtmAfter = created.find((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('prs.lgtmDone'))
  assert.ok(batchLgtmAfter, 'the batch button changes to the 已加分 state')
  assert.equal(batchLgtmAfter.props.disabled, true, 'an already-approved selection cannot be approved again')
  assert.equal(created.some((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('prs.lgtm') && !JSON.stringify(node.children).includes('prs.lgtmDone')), false, 'the old 加分 label is gone for an all-approved selection')
  const doneLgtm = created.find((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('lgtm.done'))
  assert.ok(doneLgtm, 'done button after results')
  doneLgtm.props.onClick()
  await settle()
  assert.equal(created.some((node) => node.props?.role === 'dialog' && String(node.props?.['aria-label']).startsWith('lgtm.title')), false, 'modal closes')

  // --- natural-language command input: review starts reviews; 加分 opens the same confirmation modal
  let commandInput = created.find((node) => node.props?.['aria-label'] === 'command.label')
  assert.ok(commandInput, 'natural-language command input rendered')
  commandInput.props.onChange({ target: { value: 'ops-rec仓库，检视一下 7、8 等 PR' } })
  await settle()
  const runCommand = created.find((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('command.run'))
  assert.ok(runCommand, 'command run button rendered')
  assert.equal(runCommand.props.disabled, false)
  runCommand.props.onClick()
  await settle()
  assert.deepEqual(commandPosts.at(-1), { text: 'ops-rec仓库，检视一下 7、8 等 PR', repo: 'Ascend/ops-rec' })
  assert.deepEqual(reviewPosts.at(-1), { repo: 'Ascend/ops-rec', numbers: [7, 8], force: false })

  commandInput = created.find((node) => node.props?.['aria-label'] === 'command.label')
  commandInput.props.onChange({ target: { value: 'ops-rec 7、8 加分' } })
  await settle()
  const runCommandLgtm = created.find((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('command.run'))
  runCommandLgtm.props.onClick()
  await settle()
  assert.deepEqual(commandPosts.at(-1), { text: 'ops-rec 7、8 加分', repo: 'Ascend/ops-rec' })
  const commandLgtmModal = created.find((node) => node.props?.role === 'dialog' && String(node.props?.['aria-label']).startsWith('lgtm.title'))
  assert.ok(commandLgtmModal, 'a 加分 command opens the confirmation dialog')
  assert.equal(lgtmPosts.length, 1, 'still nothing posted before confirmation')
  const confirmCommandLgtm = created.find((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('lgtm.confirm'))
  confirmCommandLgtm.props.onClick()
  await settle()
  assert.deepEqual(lgtmPosts.at(-1), { repo: 'Ascend/ops-rec', numbers: [7, 8] })
  const closeLgtm = created.find((node) => node.props?.onClick !== undefined && JSON.stringify(node.children).includes('lgtm.done'))
  closeLgtm.props.onClick()
  await settle()

  // Settings dialog: the skill library lists imported skills; import and remove call the host routes.
  const settingsButton = created.find((node) => node.props?.onClick !== undefined && node.children?.includes('settings.title'))
  assert.ok(settingsButton, 'settings button rendered')
  settingsButton.props.onClick()
  await settle()
  assert.ok(created.some((node) => node.props?.className === 'gcr-skill-list'), 'skill library list rendered')
  assert.equal(created.filter((node) => node.props?.className === 'gcr-skill-row').length, 2)
  const importButton = created.find((node) => node.props?.onClick !== undefined && node.children?.includes('settings.importSkill'))
  assert.ok(importButton, 'choose-folder import button rendered')
  importButton.props.onClick()
  await settle()
  assert.deepEqual(skillPosts.filter((item) => item.kind === 'import').at(-1), { kind: 'import', body: {} })
  const removeSkillButton = created.find((node) => node.props?.onClick !== undefined && node.children?.includes('settings.remove'))
  assert.ok(removeSkillButton, 'remove skill button rendered')
  removeSkillButton.props.onClick()
  await settle()
  assert.deepEqual(skillPosts.filter((item) => item.kind === 'remove').at(-1), { kind: 'remove', body: { name: 'review-skill' } })
  unmount()

  // Every item of the three-column grid states its row; auto-placement wraps to
  // a second row as soon as one column is skipped in the DOM order.
  const css = source.slice(source.indexOf('const CSS = `'), source.indexOf('`\n\n    function shortSha'))
  const base = css.slice(0, css.indexOf('@container gcr-body'))
  for (const selector of ['.gcr-pane--list', '.gcr-splitter--list', '.gcr-pane--findings', '.gcr-splitter--findings', '.gcr-pane--detail']) {
    const rule = base.slice(base.indexOf(`${selector} {`))
    assert.match(rule.slice(0, rule.indexOf('}')), /grid-column: \d+; grid-row: 1;/, `${selector} needs an explicit row`)
  }

  // The row is a <button>; without a reset the browser paints its grey face
  // over the state fill and behind the pull request title.
  const mainRule = css.slice(css.indexOf('.gcr-pr-main {'))
  const mainBody = mainRule.slice(0, mainRule.indexOf('}'))
  assert.match(mainBody, /background: transparent/, 'the PR row button must not paint a background')
  assert.match(mainBody, /border: 0/, 'the PR row button must not paint a border')
  assert.match(mainBody, /color: inherit/, 'the PR row button must inherit the row text colour')
})
