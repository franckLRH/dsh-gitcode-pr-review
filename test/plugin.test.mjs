import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { Readable } from 'node:stream'
import test from 'node:test'

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gcr-plugin-test-'))
const tokenFile = path.join(tempRoot, 'token')
await fs.writeFile(tokenFile, 'test-token\n', 'utf8')
// Skill fixtures: the plugin no longer bundles review rules. A skill folder is
// imported (copied) into <stateDir>/skills and read from there afterwards.
const SKILL_RULES_MARKER = 'SKILL_RULES_MARKER_7f3a'
const SKILL_DEFECT_MARKER = 'SKILL_DEFECT_MARKER_9c1e'
const SKILL_WORKFLOW_MARKER = 'SKILL_WORKFLOW_MARKER_SHOULD_NOT_LOAD'
const skillContent = `# 测试检视 Skill\n\n${SKILL_RULES_MARKER}：只报告有证据的问题。\n`
const fixtureReviewDir = path.join(tempRoot, 'skill-fixtures', 'review-skill')
await fs.mkdir(path.join(fixtureReviewDir, 'references'), { recursive: true })
await fs.writeFile(path.join(fixtureReviewDir, 'SKILL.md'), `---\nname: review-skill\ndescription: 测试用检视 Skill\n---\n\n${skillContent}`, 'utf8')
await fs.writeFile(path.join(fixtureReviewDir, 'references', 'defect-patterns.md'), `# 测试缺陷库\n\n${SKILL_DEFECT_MARKER}\n`, 'utf8')
await fs.writeFile(path.join(fixtureReviewDir, 'references', 'workflow.md'), `# 测试流程\n\n${SKILL_WORKFLOW_MARKER}\n`, 'utf8')
const fixtureExtraDir = path.join(tempRoot, 'skill-fixtures', 'extra-skill')
await fs.mkdir(path.join(fixtureExtraDir, 'references'), { recursive: true })
await fs.writeFile(path.join(fixtureExtraDir, 'SKILL.md'), '---\nname: extra-skill\ndescription: 第二个检视 Skill\n---\n\n# 额外规则\n\nEXTRA_SKILL_MARKER：只报新增风险。\n', 'utf8')
await fs.writeFile(path.join(fixtureExtraDir, 'references', 'notes.md'), '# 备注\n\nEXTRA_REFERENCE_MARKER\n', 'utf8')

async function seedLibrary(stateDir, names = ['review-skill']) {
  for (const name of names) {
    const source = name === 'extra-skill' ? fixtureExtraDir : fixtureReviewDir
    await fs.cp(source, path.join(stateDir, 'skills', name), { recursive: true })
  }
}

const mainStateDir = path.join(tempRoot, 'state')
await seedLibrary(mainStateDir, ['review-skill'])
for (const variable of ['GC_TOKEN', 'GITCODE_TOKEN', 'ATOMGIT_TOKEN']) delete process.env[variable]

const HEAD_SHA = '1111111111111111111111111111111111111111'
const BASE_SHA = '2222222222222222222222222222222222222222'
const DIFF = '@@ -1,2 +1,3 @@\n line1\n-old\n+new2\n+new3\n'
const FILE_TEXT = 'line1\nnew2\nnew3\n'
const REVIEW_JSON = JSON.stringify({
  summary: '这个 PR 新增了一个示例校验。',
  findings: [
    {
      category: '输入校验 / 边界',
      title: '示例问题：没有校验输入为空',
      severity: 'P2',
      path: 'src/a.py',
      line: 2,
      description: 'src/a.py:2 新增了处理逻辑，但没有校验空输入，可能导致下游异常。',
      suggestion: '在入口处补充空输入校验，并增加空输入用例。',
    },
  ],
  verified: ['已核对示例文件上下文。'],
})

const postedComments = []
const postedPrComments = []
const requests = []
let nextCommentId = 99
const currentUser = { id: 'current-user-id', login: 'tester', name: 'tester' }
// Pull request #2 is reviewed while open, then merged, and leaves the open list.
// `pr1States` is consumed one answer per detail read, so a test can make the
// pull request merge right after a comment goes out.
let pr1States = []
let pr2State = 'open'
let deleteStatus = 405

const fakeServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const apiPath = url.pathname.replace(/^\/api\/v5/, '')
  requests.push({ method: req.method, path: apiPath, search: url.search })
  const send = (status, body) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(body))
  }
  let body = ''
  for await (const chunk of req) body += chunk
  if (req.method === 'GET' && apiPath === '/user') {
    send(200, currentUser)
    return
  }
  if (req.method === 'GET' && apiPath === '/repos/Ascend/ops-rec/pulls') {
    if (url.searchParams.get('state') === 'merged') {
      send(200, [{
        number: 3,
        title: '已合入的 PR 3',
        state: 'merged',
        draft: false,
        user: { login: 'carol' },
        web_url: 'https://gitcode.com/Ascend/ops-rec/pull/3',
        head: { sha: 'c'.repeat(40), ref: 'done' },
        base: { sha: BASE_SHA, ref: 'master' },
        created_at: '2026-12-16T10:00:00+08:00',
        updated_at: '2026-12-17T12:00:00+08:00',
        added_lines: 5,
        removed_lines: 1,
      }])
      return
    }
    send(200, [{
      number: 1,
      title: '示例 PR',
      state: 'open',
      draft: false,
      user: { login: 'author' },
      web_url: 'https://gitcode.com/Ascend/ops-rec/pull/1',
      head: { sha: HEAD_SHA, ref: 'feature' },
      base: { sha: BASE_SHA, ref: 'master' },
      created_at: '2026-12-17T10:00:00+08:00',
      updated_at: '2026-12-17T11:00:00+08:00',
      added_lines: 2,
      removed_lines: 1,
    }])
    return
  }
  if (req.method === 'GET' && (apiPath === '/repos/Ascend/ops-rec/pulls/1' || apiPath === '/repos/Ascend/ops-rec/pulls/2')) {
    const isSecond = apiPath.endsWith('/2')
    const state = isSecond ? pr2State : (pr1States.length > 0 ? pr1States.shift() : 'open')
    send(200, {
      number: isSecond ? 2 : 1,
      title: isSecond ? '已合入的 PR' : '示例 PR',
      state,
      draft: false,
      body: '## 说明\n示例 PR。',
      user: { login: 'author' },
      web_url: 'https://gitcode.com/Ascend/ops-rec/pull/1',
      head: { sha: HEAD_SHA, ref: 'feature' },
      base: { sha: BASE_SHA, ref: 'master' },
    })
    return
  }
  const commentDelete = apiPath.match(/^\/repos\/Ascend\/ops-rec\/pulls\/comments\/(\d+)$/)
  if (req.method === 'DELETE' && commentDelete) {
    send(deleteStatus, deleteStatus === 200 ? {} : { message: 'Method Not Allowed' })
    return
  }
  if (req.method === 'GET' && (apiPath === '/repos/Ascend/ops-rec/pulls/1/files' || apiPath === '/repos/Ascend/ops-rec/pulls/2/files')) {
    send(200, [{
      filename: 'src/a.py',
      additions: 2,
      deletions: 1,
      patch: {
        diff: DIFF,
        old_path: 'src/a.py',
        new_path: 'src/a.py',
        new_file: false,
        deleted_file: false,
        renamed_file: false,
        too_large: false,
      },
    }])
    return
  }
  if (req.method === 'GET' && (apiPath === '/repos/Ascend/ops-rec/pulls/1/comments' || apiPath === '/repos/Ascend/ops-rec/pulls/2/comments')) {
    const number = apiPath.endsWith('/2/comments') ? 2 : 1
    const diff = number === 1 ? postedComments : []
    const ordinary = postedPrComments.filter((item) => item.number === number)
    send(200, [
      ...diff.map((item) => ({
        id: item.id,
        body: item.body,
        comment_type: 'diff_comment',
        discussion_id: 'discussion-1',
        diff_position: { start_new_line: item.position },
        resolved: false,
        user: { login: 'tester' },
        created_at: '2026-12-17T11:00:00+08:00',
        updated_at: '2026-12-17T11:00:00+08:00',
      })),
      ...ordinary.map((item) => ({
        id: item.id,
        body: item.body,
        comment_type: 'pr_comment',
        discussion_id: `discussion-pr-${item.id}`,
        user: item.user,
        created_at: item.created_at,
        updated_at: item.created_at,
      })),
    ])
    return
  }
  const commentDetail = apiPath.match(/^\/repos\/Ascend\/ops-rec\/pulls\/comments\/(\d+)$/)
  if (req.method === 'GET' && commentDetail) {
    const item = postedComments.find((entry) => String(entry.id) === commentDetail[1])
    if (!item) {
      send(404, { message: 'not found' })
      return
    }
    send(200, {
      id: item.id,
      body: item.body,
      comment_type: 'DiffNote',
      discussion_id: 'discussion-1',
      resolved: false,
      is_outdated: false,
      position: {
        base_sha: BASE_SHA,
        start_sha: BASE_SHA,
        head_sha: HEAD_SHA,
        old_path: 'src/a.py',
        new_path: 'src/a.py',
        new_line: item.position,
        old_line: null,
        position_type: 'text',
      },
    })
    return
  }
  if (req.method === 'GET' && (apiPath === '/repos/Ascend/ops-rec/contents/src/a.py' || apiPath === '/repos/Ascend/ops-rec/contents/src/b.py')) {
    send(200, {
      type: 'file',
      encoding: 'base64',
      size: String(Buffer.byteLength(FILE_TEXT)),
      name: 'a.py',
      path: 'src/a.py',
      content: Buffer.from(FILE_TEXT, 'utf8').toString('base64'),
    })
    return
  }
  if (req.method === 'POST' && (apiPath === '/repos/Ascend/ops-rec/pulls/1/comments' || apiPath === '/repos/Ascend/ops-rec/pulls/2/comments')) {
    const number = apiPath.includes('/pulls/2/') ? 2 : 1
    if (String(req.headers['content-type'] || '').includes('application/json')) {
      const payload = JSON.parse(body || '{}')
      const item = {
        number,
        id: nextCommentId,
        body: payload.body,
        user: currentUser,
        created_at: new Date().toISOString(),
      }
      nextCommentId += 1
      postedPrComments.push(item)
      send(200, { id: String(item.id), body: item.body })
      return
    }
    const form = new URLSearchParams(body)
    const item = {
      id: nextCommentId,
      body: form.get('body'),
      path: form.get('path'),
      position: Number(form.get('position')),
      commentType: form.get('comment_type'),
    }
    nextCommentId += 1
    postedComments.push(item)
    send(201, { id: 'discussion-1', body: item.body })
    return
  }
  send(404, { message: `unknown ${req.method} ${apiPath}` })
})

await new Promise((resolve) => fakeServer.listen(0, '127.0.0.1', resolve))
const port = fakeServer.address().port
const apiBase = `http://127.0.0.1:${port}/api/v5`

const { apply } = await import('../index.js')
const routes = new Map()
let fakeModelCalls = 0
const seenSystems = []
const seenModels = []
const fakeDefaultModel = {
  currentSelection: () => ({ provider: 'fake-provider', model: 'fake-model' }),
}
const credentialStore = new Map()
const configEdits = []
const fakeCredentials = {
  async resolve(ref) {
    return credentialStore.has(ref) ? { value: credentialStore.get(ref), source: 'store' } : undefined
  },
  async describe(ref) {
    const value = credentialStore.get(ref)
    return {
      configured: credentialStore.has(ref),
      source: credentialStore.has(ref) ? 'store' : undefined,
      writable: true,
      masked: credentialStore.has(ref) ? `****${String(value).slice(-4)}` : undefined,
    }
  },
  async set(ref, value) { credentialStore.set(ref, value) },
  async unset(ref) { credentialStore.delete(ref) },
}
const fakeConfigEditor = {
  async edit(_entry, change) {
    configEdits.push(change({ repos: ['Ascend/ops-rec'], provider: '', model: '', maxFindings: 15 }))
  },
}
const ctx = {
  fiber: { entry: 'include:gitcode-pr-review' },
  logger: () => ({ info() {}, warn() {}, error() {} }),
  connection: { admit: () => ({ peer: { id: 'test' } }) },
  webServer: {
    register: (route) => {
      routes.set(route.path, route)
      return () => {}
    },
  },
  effect: (fn) => fn(),
  get: (name) => (name === 'agentDefaultModel' ? fakeDefaultModel
    : name === 'credentials' ? fakeCredentials
      : name === 'configEditor' ? fakeConfigEditor
        : undefined),
  llm: {
    listProviders: () => [{ id: 'fake-provider', name: 'Fake provider' }],
    async listModels(provider) {
      return provider === 'fake-provider'
        ? [{ id: 'fake-model', name: 'Fake model' }, { id: 'other-model', name: 'Other model' }]
        : []
    },
    async resolveModelInfo(provider, model) {
      return {
        provider,
        id: model,
        name: model,
        context: { contextWindow: 1_000_000 },
        ...(model === 'other-model'
          ? { reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High', description: 'More thinking' }], defaultEffort: 'off' } }
          : {}),
      }
    },
    async *stream(options) {
      fakeModelCalls += 1
      seenModels.push(options.model)
      seenSystems.push(typeof options.system === 'string' ? options.system : '')
      const text = options.messages?.[0]?.content?.[0]?.text || ''
      let output = '原意见成立，示例校验缺口确实存在。'
      if (!text.includes('用户本次质疑/追问')) {
        const review = JSON.parse(REVIEW_JSON)
        review.findings[0].title = `${review.findings[0].title} #${fakeModelCalls}`
        output = JSON.stringify(review)
      }
      yield { type: 'text-delta', index: 0, text: output }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  },
}

apply(ctx, {
  repos: ['Ascend/ops-rec'],
  apiBase,
  tokenFile,
  stateDir: mainStateDir,
  provider: 'fake-provider',
  model: 'fake-model',
  reviewTimeoutMs: 30_000,
  questionTimeoutMs: 30_000,
  localRepoRoots: [],
})

function makeCall(routeMap) {
  return function call(routePath, method, url, payload) {
    const route = routeMap.get(routePath)
    assert.ok(route, `route ${routePath} is registered`)
    const req = Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload), 'utf8')])
    req.method = method
    req.url = url
    req.headers = {}
    let finished
    const done = new Promise((resolve) => { finished = resolve })
    const response = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value },
      end(data) {
        this.text = data === undefined ? '' : String(data)
        finished()
      },
    }
    route.handler(req, response, { principal: { id: 'test' } })
    return done.then(() => ({
      status: response.statusCode,
      text: response.text,
      json: response.text === '' ? null : JSON.parse(response.text),
    }))
  }
}

const call = makeCall(routes)

async function waitFor(check, timeoutMs = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('timed out waiting for the plugin state')
}

test.after(async () => {
  await new Promise((resolve) => fakeServer.close(resolve))
  await fs.rm(tempRoot, { recursive: true, force: true })
})

test('reviews, questions and publishes one inline comment', async () => {
  const config = await call('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(config.status, 200)
  assert.equal(config.json.token.present, true)
  assert.equal(config.json.model.provider, 'fake-provider')

  const list = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
  assert.equal(list.status, 200)
  assert.deepEqual(list.json.prs.map((item) => item.number), [3, 1], 'PR number high to low by default')
  assert.equal(list.json.prs[0].review, null)

  const started = await call('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec',
    numbers: [1],
  })
  assert.equal(started.status, 200)
  assert.deepEqual(started.json.started, [1])

  const reviewed = await waitFor(async () => {
    const result = await call('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')
    return result.status === 200 ? result.json.record : null
  })
  assert.equal(reviewed.findings.length, 1)
  assert.equal(reviewed.findings[0].category, '输入校验 / 边界')
  assert.equal(reviewed.findings[0].line, 2)
  assert.equal(reviewed.findings[0].status, 'draft')
  assert.equal(reviewed.findings[0].path, 'src/a.py')
  assert.match(reviewed.findings[0].snippet, /2 >\| new2/)
  assert.equal(reviewed.headSha, HEAD_SHA)
  assert.match(reviewed.summary, /示例校验/)

  const listing = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
  assert.equal(listing.json.prs.find((item) => item.number === 1).review.findingsCount, 1)

  const findingId = reviewed.findings[0].id
  const asked = await call('/gitcode-pr-review/question', 'POST', '/gitcode-pr-review/question', {
    repo: 'Ascend/ops-rec',
    number: 1,
    findingId,
    question: '这个真的成立吗？',
  })
  assert.equal(asked.status, 200)
  assert.equal(asked.json.finding.questions.length, 1)
  assert.match(asked.json.finding.questions[0].answer, /原意见成立/)
  assert.equal(fakeModelCalls, 2)

  const published = await call('/gitcode-pr-review/publish', 'POST', '/gitcode-pr-review/publish', {
    repo: 'Ascend/ops-rec',
    number: 1,
    findingId,
  })
  assert.equal(published.status, 200, published.text)
  assert.equal(published.json.finding.status, 'published')
  assert.equal(published.json.finding.noteId, 99)
  assert.match(published.json.finding.attemptBody, /^【输入校验 \/ 边界】/)
  assert.equal(postedComments.length, 1)
  assert.equal(postedComments[0].commentType, 'diff_comment')
  assert.equal(postedComments[0].path, 'src/a.py')
  assert.equal(postedComments[0].position, 2)
  assert.match(postedComments[0].body, /^【输入校验 \/ 边界】示例问题：没有校验输入为空/)
  assert.match(postedComments[0].body, /\n\n问题描述：/)
  assert.match(postedComments[0].body, /\n\n建议：/)

  const again = await call('/gitcode-pr-review/publish', 'POST', '/gitcode-pr-review/publish', {
    repo: 'Ascend/ops-rec',
    number: 1,
    findingId,
  })
  assert.equal(again.status, 409)
  assert.equal(again.json.error.code, 'already-published')
  assert.equal(postedComments.length, 1)
})

test('list query, stats and the failure log', async () => {
  const filtered = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec&q=%E7%A4%BA%E4%BE%8B&sort=number-asc')
  assert.equal(filtered.status, 200)
  assert.equal(filtered.json.total, 2, 'the open pull request and the merged one')
  assert.equal(filtered.json.prs.length, 1)
  assert.equal(filtered.json.prs[0].number, 1)
  assert.equal(filtered.json.query.q, '示例')
  assert.equal(filtered.json.query.sort, 'number-asc')

  const empty = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec&q=nothing-matches')
  assert.equal(empty.json.total, 2)
  assert.equal(empty.json.prs.length, 0)

  // Merged pull requests are listed too; default order is PR number descending.
  const all = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
  assert.deepEqual(all.json.prs.map((item) => item.number), [3, 1])
  assert.equal(all.json.prs[0].state, 'merged')
  assert.equal(all.json.query.sort, 'number-desc')

  const stats = await call('/gitcode-pr-review/stats', 'GET', '/gitcode-pr-review/stats')
  assert.equal(stats.status, 200)
  assert.equal(stats.json.stats.reviewedPrs, 1)
  assert.equal(stats.json.stats.lines, 3)
  assert.equal(stats.json.stats.findings, 1)
  assert.equal(stats.json.stats.published, 1)
  assert.equal(stats.json.stats.failures, 0)

  // A second plugin instance whose model always fails: the reason must reach the state file.
  const routes2 = new Map()
  const ctx2 = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    connection: { admit: () => ({ peer: { id: 'test' } }) },
    webServer: {
      register: (route) => {
        routes2.set(route.path, route)
        return () => {}
      },
    },
    effect: (fn) => fn(),
    get: (name) => (name === 'agentDefaultModel' ? fakeDefaultModel : undefined),
    llm: {
      async *stream() {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom from upstream', code: 'UPSTREAM' } } }
      },
    },
  }
  const stateDir2 = path.join(tempRoot, 'state-failing')
  await seedLibrary(stateDir2, ['review-skill'])
  apply(ctx2, {
    repos: ['Ascend/ops-rec'],
    apiBase,
    tokenFile,
    stateDir: stateDir2,
    provider: 'fake-provider',
    model: 'fake-model',
    reviewTimeoutMs: 30_000,
    questionTimeoutMs: 30_000,
    localRepoRoots: [],
  })
  const call2 = makeCall(routes2)
  const started = await call2('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec',
    numbers: [1],
  })
  assert.equal(started.status, 200)
  const failed = await waitFor(async () => {
    const result = await call2('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
    const job = result.json.jobs.find((item) => item.number === 1)
    return job && job.status === 'error' ? job : null
  })
  assert.match(failed.message, /boom from upstream/)

  const saved = JSON.parse(await fs.readFile(path.join(stateDir2, 'state.json'), 'utf8'))
  assert.equal(saved.reviews['Ascend/ops-rec#1'], undefined)
  assert.equal(saved.failures.length, 1)
  assert.equal(saved.failures[0].repo, 'Ascend/ops-rec')
  assert.equal(saved.failures[0].number, 1)
  assert.equal(saved.failures[0].stage, '请求模型检视')
  assert.equal(saved.failures[0].code, 'model')
  assert.match(saved.failures[0].message, /boom from upstream/)
  assert.equal(saved.failures[0].model, 'fake-provider/fake-model')

  const stats2 = await call2('/gitcode-pr-review/stats', 'GET', '/gitcode-pr-review/stats')
  assert.equal(stats2.json.stats.failures, 1)
  assert.equal(stats2.json.stats.reviewedPrs, 0)
})

test('model catalog and the model chosen on the page', async () => {
  const catalog = await call('/gitcode-pr-review/models', 'GET', '/gitcode-pr-review/models')
  assert.equal(catalog.status, 200)
  assert.equal(catalog.json.groups.length, 1)
  assert.equal(catalog.json.groups[0].id, 'fake-provider')
  assert.deepEqual(catalog.json.groups[0].models.map((item) => item.id), ['fake-model', 'other-model'])
  assert.deepEqual(catalog.json.groups[0].models[1].reasoning.efforts.map((item) => item.id), ['off', 'high'])
  assert.deepEqual(catalog.json.default, { provider: 'fake-provider', model: 'fake-model', reasoningEffort: null })
  assert.equal(catalog.json.preference, null)

  const chosen = await call('/gitcode-pr-review/model', 'POST', '/gitcode-pr-review/model', {
    provider: 'fake-provider',
    model: 'other-model',
    reasoningEffort: 'high',
  })
  assert.equal(chosen.status, 200)
  const config = await call('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(config.json.model.source, 'preference')
  assert.equal(config.json.model.model, 'other-model')
  assert.equal(config.json.model.reasoningEffort, 'high')

  const started = await call('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec',
    numbers: [1],
    force: true,
  })
  assert.equal(started.status, 200)
  const finished = await waitFor(async () => {
    const result = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
    const job = result.json.jobs.find((item) => item.number === 1)
    return job && (job.status === 'done' || job.status === 'error') ? job : null
  })
  assert.equal(finished.status, 'done', finished.message)
  assert.equal(seenModels.at(-1), 'other-model')
  const saved = JSON.parse(await fs.readFile(path.join(tempRoot, 'state', 'state.json'), 'utf8'))
  assert.deepEqual(saved.preferences.model, { provider: 'fake-provider', model: 'other-model', reasoningEffort: 'high' })
  assert.equal(saved.reviews['Ascend/ops-rec#1'].model, 'fake-provider/other-model')

  const follow = await call('/gitcode-pr-review/model', 'POST', '/gitcode-pr-review/model', { followDefault: true })
  assert.equal(follow.status, 200)
  const configAfter = await call('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(configAfter.json.model.source, 'default')
  assert.equal(configAfter.json.model.model, 'fake-model')

  const bad = await call('/gitcode-pr-review/model', 'POST', '/gitcode-pr-review/model', { provider: '', model: '' })
  assert.equal(bad.status, 400)
})

test('settings, tracked merged pull requests and the merged publishing rules', async () => {
  // --- repositories are saved through the config editor, other fields kept
  const saved = await call('/gitcode-pr-review/settings', 'POST', '/gitcode-pr-review/settings', {
    repos: ['Ascend/ops-rec', 'Ascend/fbgemm-ascend', 'Ascend/ops-rec'],
  })
  assert.equal(saved.status, 200, saved.text)
  assert.deepEqual(saved.json.repos, ['Ascend/ops-rec', 'Ascend/fbgemm-ascend'])
  assert.deepEqual(configEdits.at(-1).repos, ['Ascend/ops-rec', 'Ascend/fbgemm-ascend'])
  assert.equal(configEdits.at(-1).maxFindings, 15, 'unrelated config fields survive the edit')
  for (const repos of [['bad'], [], ['a/b/c']]) {
    const rejected = await call('/gitcode-pr-review/settings', 'POST', '/gitcode-pr-review/settings', { repos })
    assert.equal(rejected.status, 400)
  }

  // --- the skill library is listed for the page; the review falls back to
  //     the library when no page preference or config default was chosen
  const beforeCapability = await call('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(beforeCapability.json.reviewSkill, '')
  assert.equal(beforeCapability.json.reviewSkillPreference, '')
  assert.equal(beforeCapability.json.capability.source, 'skill')
  assert.equal(beforeCapability.json.capability.name, 'review-skill')
  assert.equal(beforeCapability.json.capability.fallbackReason, null)
  assert.equal(beforeCapability.json.skills.root, path.join(mainStateDir, 'skills'))
  assert.deepEqual(beforeCapability.json.skills.items.map((item) => item.name), ['review-skill'])
  const savedSkill = await call('/gitcode-pr-review/settings', 'POST', '/gitcode-pr-review/settings', { reviewSkill: 'review-skill' })
  assert.equal(savedSkill.status, 200, savedSkill.text)
  assert.equal(savedSkill.json.reviewSkill, 'review-skill')
  assert.equal(configEdits.at(-1).reviewSkill, 'review-skill')
  assert.deepEqual(configEdits.at(-1).repos, ['Ascend/ops-rec'], 'other config fields survive')
  const clearedSkill = await call('/gitcode-pr-review/settings', 'POST', '/gitcode-pr-review/settings', { reviewSkill: '' })
  assert.equal(clearedSkill.status, 200, clearedSkill.text)
  assert.equal(configEdits.at(-1).reviewSkill, '')
  for (const body of [{ reviewSkill: 'missing-skill' }, { reviewSkill: 'Bad_Name' }, { reviewSkill: 42 }, {}]) {
    const rejectedSkill = await call('/gitcode-pr-review/settings', 'POST', '/gitcode-pr-review/settings', body)
    assert.equal(rejectedSkill.status, 400, JSON.stringify(body))
  }

  // --- the token goes through the DSH credential store and never comes back
  const before = await call('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(before.json.token.managed, true)
  assert.equal(before.json.token.writable, true)
  assert.equal(before.json.canSaveRepos, true)
  const set = await call('/gitcode-pr-review/token', 'POST', '/gitcode-pr-review/token', { token: 'secret-token-1234' })
  assert.equal(set.status, 200, set.text)
  assert.equal(set.json.token.present, true)
  assert.equal(set.json.token.source, 'store')
  assert.equal(set.json.token.masked, '****1234')
  assert.equal(credentialStore.get('GITCODE_TOKEN'), 'secret-token-1234')
  assert.ok(!set.text.includes('secret-token-1234'), 'the token is never echoed')
  const blank = await call('/gitcode-pr-review/token', 'POST', '/gitcode-pr-review/token', { token: '   ' })
  assert.equal(blank.status, 400)
  const cleared = await call('/gitcode-pr-review/token', 'POST', '/gitcode-pr-review/token', { clear: true })
  assert.equal(cleared.status, 200)
  assert.equal(credentialStore.has('GITCODE_TOKEN'), false)

  // --- a reviewed pull request that merged stays in the list as merged
  const started = await call('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec',
    numbers: [2],
    force: true,
  })
  assert.equal(started.status, 200)
  await waitFor(async () => {
    const result = await call('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=2')
    return result.status === 200 ? result.json.record : null
  })
  pr2State = 'merged'
  const list = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
  const tracked = list.json.prs.find((item) => item.number === 2)
  assert.ok(tracked, 'the merged pull request stays in the list')
  assert.equal(tracked.state, 'merged')
  assert.equal(tracked.review.findingsCount, 1)
  assert.equal(list.json.prs[0].number, 3, 'PR number high to low by default')

  // --- publishing on a merged pull request is refused and the state is kept
  const record = (await call('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')).json.record
  const draft = record.findings.find((item) => item.status !== 'published')
  assert.ok(draft, 'PR #1 has a draft finding')
  const countBefore = postedComments.length
  pr1States = ['merged']
  const refused = await call('/gitcode-pr-review/publish', 'POST', '/gitcode-pr-review/publish', {
    repo: 'Ascend/ops-rec',
    number: 1,
    findingId: draft.id,
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.error.code, 'pr-merged')
  assert.equal(postedComments.length, countBefore, 'nothing was posted')
  const afterRefusal = (await call('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')).json.record
  assert.equal(afterRefusal.prState, 'merged')

  // --- merged right after posting: the comment is taken back when GitCode allows it
  const body = (label) => `【测试】合并后撤回 ${label}\n\n问题描述：提交后 PR 已合入，需要撤回。\n\n建议：删除这条评论。`
  pr1States = ['open', 'merged']
  deleteStatus = 405
  const late = await call('/gitcode-pr-review/publish', 'POST', '/gitcode-pr-review/publish', {
    repo: 'Ascend/ops-rec',
    number: 1,
    findingId: draft.id,
    body: body('405'),
    force: true,
  })
  assert.equal(late.status, 200, late.text)
  assert.equal(late.json.prState, 'merged')
  assert.equal(late.json.withdrawn, 'failed')
  assert.equal(late.json.finding.withdrawn, 'failed')
  assert.equal(postedComments.length, countBefore + 1)
  const afterLate = (await call('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')).json.record
  assert.equal(afterLate.prState, 'merged')
  assert.equal(afterLate.findings.find((item) => item.id === draft.id).withdrawn, 'failed')

  // --- a fresh review of the same PR, then a deletion that succeeds
  const queuedAt = Date.now()
  const again = await call('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec',
    numbers: [1],
    force: true,
  })
  assert.equal(again.status, 200)
  await waitFor(async () => {
    const result = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
    const job = result.json.jobs.find((item) => item.number === 1)
    if (job && job.status === 'error') throw new Error(job.message)
    return job && job.status === 'done' && job.queuedAt >= queuedAt ? job : null
  })
  const fresh = (await call('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')).json.record
  const next = fresh.findings[0]
  pr1States = ['open', 'merged']
  deleteStatus = 200
  const removed = await call('/gitcode-pr-review/publish', 'POST', '/gitcode-pr-review/publish', {
    repo: 'Ascend/ops-rec',
    number: 1,
    findingId: next.id,
    body: body('200'),
    force: true,
  })
  assert.equal(removed.status, 200, removed.text)
  assert.equal(removed.json.withdrawn, 'deleted')
  assert.equal(removed.json.finding.withdrawn, 'deleted')
})

test('read marks are stored on the host and returned with the list', async () => {
  const marked = await call('/gitcode-pr-review/read', 'POST', '/gitcode-pr-review/read', {
    repo: 'Ascend/ops-rec',
    numbers: [1, 3],
    read: true,
  })
  assert.equal(marked.status, 200, marked.text)
  assert.equal(marked.json.read, true)
  assert.deepEqual(marked.json.numbers, [1, 3])
  assert.equal(marked.json.readFor[1], true)
  assert.equal(marked.json.readFor[3], true)
  assert.equal(typeof marked.json.at, 'string')

  let list = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
  const readOf = (rows, number) => rows.find((item) => item.number === number)
  assert.equal(readOf(list.json.prs, 1).read, true)
  assert.equal(readOf(list.json.prs, 3).read, true)
  assert.equal(readOf(list.json.prs, 1).readAt.length > 0, true)

  // Unmark the merged pull request again; the open one stays read.
  const unmarked = await call('/gitcode-pr-review/read', 'POST', '/gitcode-pr-review/read', {
    repo: 'Ascend/ops-rec',
    numbers: [3],
    read: false,
  })
  assert.equal(unmarked.status, 200, unmarked.text)
  assert.equal(unmarked.json.readFor[3], false)
  list = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
  assert.equal(readOf(list.json.prs, 1).read, true)
  assert.equal(readOf(list.json.prs, 3).read, false)

  // Saved in preferences and still there after the plugin reloads.
  const saved = JSON.parse(await fs.readFile(path.join(tempRoot, 'state', 'state.json'), 'utf8'))
  assert.equal(typeof saved.preferences.read['Ascend/ops-rec#1'].at, 'string')
  assert.equal(saved.preferences.read['Ascend/ops-rec#3'], undefined)

  // Invalid requests are refused.
  assert.equal((await call('/gitcode-pr-review/read', 'POST', '/gitcode-pr-review/read', {
    repo: 'Ascend/ops-rec', numbers: [], read: true,
  })).status, 400)
  assert.equal((await call('/gitcode-pr-review/read', 'POST', '/gitcode-pr-review/read', {
    repo: 'not/configured', numbers: [1], read: true,
  })).status, 400)
})

test('the PR list sends date bounds to GitCode and reuses its short cache', async () => {
  const range = '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec&field=created&from=2026-12-17&to=2026-12-18'
  const listCalls = () => requests.filter((item) => item.method === 'GET' && item.path === '/repos/Ascend/ops-rec/pulls')

  const before = listCalls().length
  const ranged = await call('/gitcode-pr-review/prs', 'GET', range)
  assert.equal(ranged.status, 200, ranged.text)
  const asked = listCalls().slice(before)
  assert.ok(asked.length > 0, 'the list was fetched')
  const openAsk = asked.find((item) => item.search.includes('state=open'))
  assert.ok(openAsk, 'open pull requests were fetched')
  assert.ok(openAsk.search.includes('created_after='), 'created_after is sent to GitCode')
  assert.ok(openAsk.search.includes('created_before='), 'created_before is sent to GitCode')
  assert.deepEqual(ranged.json.prs.map((item) => item.number), [1], 'the date range filters the rows')

  // The same window is served from the short cache.
  const beforeCached = listCalls().length
  const cached = await call('/gitcode-pr-review/prs', 'GET', range)
  assert.equal(cached.status, 200)
  assert.equal(listCalls().length, beforeCached, 'a repeated window does not read GitCode again')

  // A manual refresh bypasses the cache and reads GitCode again.
  const beforeRefresh = listCalls().length
  const refreshed = await call('/gitcode-pr-review/prs', 'GET', `${range}&refresh=1`)
  assert.equal(refreshed.status, 200)
  assert.ok(listCalls().length > beforeRefresh, 'refresh=1 bypasses the cache')
})

test('rejecting a finding stores a lesson and feeds false-positive rules into later reviews', async () => {
  // Fresh review of PR #1 so there is a draft finding to reject.
  const queuedAt = Date.now()
  const started = await call('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec', numbers: [1], force: true,
  })
  assert.equal(started.status, 200)
  await waitFor(async () => {
    const result = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
    const job = result.json.jobs.find((item) => item.number === 1)
    if (job && job.status === 'error') throw new Error(job.message)
    return job && job.status === 'done' && job.queuedAt >= queuedAt ? job : null
  })
  const record = (await call('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')).json.record
  const finding = record.findings.find((item) => item.status === 'draft')
  assert.ok(finding, 'a draft finding exists')

  const statsBefore = (await call('/gitcode-pr-review/stats', 'GET', '/gitcode-pr-review/stats')).json.stats
  const reason = '触发路径不成立，属于误报测试'
  const rejected = await call('/gitcode-pr-review/reject', 'POST', '/gitcode-pr-review/reject', {
    repo: 'Ascend/ops-rec', number: 1, findingId: finding.id, rejected: true, reason,
  })
  assert.equal(rejected.status, 200, rejected.text)
  assert.equal(rejected.json.finding.status, 'rejected')
  assert.equal(rejected.json.finding.rejectionReason, reason)

  // Counts and statistics leave the rejected finding out.
  const list = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
  const row = list.json.prs.find((item) => item.number === 1)
  assert.equal(row.review.findingsCount, 0)
  assert.equal(row.review.rejectedCount, 1)
  const statsAfter = (await call('/gitcode-pr-review/stats', 'GET', '/gitcode-pr-review/stats')).json.stats
  assert.equal(statsAfter.findings, statsBefore.findings - 1)
  assert.equal(statsAfter.rejected, statsBefore.rejected + 1)

  // A rejected finding cannot be published.
  const blocked = await call('/gitcode-pr-review/publish', 'POST', '/gitcode-pr-review/publish', {
    repo: 'Ascend/ops-rec', number: 1, findingId: finding.id,
  })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.json.error.code, 'rejected')

  // The case is persisted as a lesson snapshot.
  let saved = JSON.parse(await fs.readFile(path.join(tempRoot, 'state', 'state.json'), 'utf8'))
  const lesson = saved.lessons.find((item) => item.findingId === finding.id)
  assert.ok(lesson, 'lesson stored')
  assert.equal(lesson.reason, reason)
  assert.equal(lesson.title, finding.title)
  assert.equal(saved.reviews['Ascend/ops-rec#1'].findings.find((item) => item.id === finding.id).status, 'rejected')

  // Restoring puts it back and removes the lesson.
  const restored = await call('/gitcode-pr-review/reject', 'POST', '/gitcode-pr-review/reject', {
    repo: 'Ascend/ops-rec', number: 1, findingId: finding.id, rejected: false,
  })
  assert.equal(restored.status, 200, restored.text)
  assert.equal(restored.json.finding.status, 'draft')
  saved = JSON.parse(await fs.readFile(path.join(tempRoot, 'state', 'state.json'), 'utf8'))
  assert.equal(saved.lessons.some((item) => item.findingId === finding.id), false)

  // Reject again, then start another review: the prompt carries the rules and lesson.
  assert.equal((await call('/gitcode-pr-review/reject', 'POST', '/gitcode-pr-review/reject', {
    repo: 'Ascend/ops-rec', number: 1, findingId: finding.id, rejected: true, reason,
  })).status, 200)
  const systemsBefore = seenSystems.length
  const queuedAt2 = Date.now()
  assert.equal((await call('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec', numbers: [1], force: true,
  })).status, 200)
  await waitFor(async () => {
    const result = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
    const job = result.json.jobs.find((item) => item.number === 1)
    if (job && job.status === 'error') throw new Error(job.message)
    return job && job.status === 'done' && job.queuedAt >= queuedAt2 ? job : null
  })
  const newSystems = seenSystems.slice(systemsBefore)
  assert.ok(newSystems.length > 0, 'the review called the model')
  assert.ok(newSystems.some((text) => text.includes('误报防范规则')), 'false-positive rules are in the review prompt')
  assert.ok(newSystems.some((text) => text.includes(reason)), 'the rejected case is in the review prompt')

  // Invalid reject requests are refused.
  assert.equal((await call('/gitcode-pr-review/reject', 'POST', '/gitcode-pr-review/reject', {
    repo: 'Ascend/ops-rec', number: 1, findingId: 'missing', rejected: true,
  })).status, 404)
  assert.equal((await call('/gitcode-pr-review/reject', 'POST', '/gitcode-pr-review/reject', {
    repo: 'not/configured', number: 1, findingId: finding.id, rejected: true,
  })).status, 400)
})

async function makeSkillInstance(stateName, config = {}, seed = ['review-skill']) {
  const stateDir = path.join(tempRoot, stateName)
  if (seed.length > 0) await seedLibrary(stateDir, seed)
  const routesMap = new Map()
  const instanceCtx = {
    fiber: { entry: 'include:gitcode-pr-review' },
    logger: () => ({ info() {}, warn() {}, error() {} }),
    connection: { admit: () => ({ peer: { id: 'test' } }) },
    webServer: {
      register: (route) => {
        routesMap.set(route.path, route)
        return () => {}
      },
    },
    effect: (fn) => fn(),
    get: (name) => (name === 'agentDefaultModel' ? fakeDefaultModel : undefined),
    llm: ctx.llm,
  }
  apply(instanceCtx, {
    repos: ['Ascend/ops-rec'],
    apiBase,
    tokenFile,
    stateDir,
    provider: 'fake-provider',
    model: 'fake-model',
    reviewTimeoutMs: 30_000,
    questionTimeoutMs: 30_000,
    localRepoRoots: [],
    ...config,
  })
  return { call: makeCall(routesMap), stateDir }
}

async function waitForReview(callFn, queuedAt) {
  await waitFor(async () => {
    const result = await callFn('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
    const job = result.json.jobs.find((item) => item.number === 1)
    if (job && job.status === 'error') throw new Error(job.message)
    return job && job.status === 'done' && (queuedAt === undefined || job.queuedAt >= queuedAt) ? job : null
  })
}

test('an imported skill drives the review rules and follows into questions', async () => {
  const { call: skillCall, stateDir: skillStateDir } = await makeSkillInstance('state-skill', { reviewSkill: 'review-skill' })
  const skillConfig = await skillCall('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(skillConfig.status, 200, skillConfig.text)
  assert.equal(skillConfig.json.reviewSkill, 'review-skill')
  assert.equal(skillConfig.json.capability.source, 'skill')
  assert.equal(skillConfig.json.capability.name, 'review-skill')
  assert.equal(skillConfig.json.capability.fallbackReason, null)
  assert.deepEqual(skillConfig.json.capability.references, ['references/defect-patterns.md'])
  assert.equal(skillConfig.json.capability.libraryRoot, path.join(skillStateDir, 'skills'))
  assert.deepEqual(skillConfig.json.skills.items.map((item) => item.name), ['review-skill'])

  const queuedAt = Date.now()
  const started = await skillCall('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec',
    numbers: [1],
    force: true,
  })
  assert.equal(started.status, 200, started.text)
  await waitForReview(skillCall, queuedAt)
  const record = (await skillCall('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')).json.record
  assert.deepEqual(record.capability, {
    source: 'skill',
    requested: 'review-skill',
    name: 'review-skill',
    path: path.join(skillStateDir, 'skills', 'review-skill', 'SKILL.md'),
    references: ['references/defect-patterns.md'],
    fallbackReason: null,
    libraryRoot: path.join(skillStateDir, 'skills'),
  })

  const reviewSystem = seenSystems.at(-1)
  assert.match(reviewSystem, /PR 检视插件工作契约/)
  assert.match(reviewSystem, new RegExp(SKILL_RULES_MARKER))
  assert.match(reviewSystem, new RegExp(SKILL_DEFECT_MARKER))
  assert.equal(reviewSystem.includes(SKILL_WORKFLOW_MARKER), false, 'workflow.md is not loaded as a review reference')
  assert.equal(reviewSystem.includes('你是 Ascend 仓库的资深代码检视员'), false, 'the plugin bundles no built-in review prompt')
  assert.match(reviewSystem, /误报防范规则/)

  // A follow-up question appends the recorded skill's rules.
  const finding = record.findings[0]
  const asked = await skillCall('/gitcode-pr-review/question', 'POST', '/gitcode-pr-review/question', {
    repo: 'Ascend/ops-rec',
    number: 1,
    findingId: finding.id,
    question: '这条意见真的成立吗？',
  })
  assert.equal(asked.status, 200, asked.text)
  const questionSystem = seenSystems.at(-1)
  assert.match(questionSystem, /你是代码检视助手/)
  assert.match(questionSystem, new RegExp(SKILL_RULES_MARKER))
  assert.equal(questionSystem.includes(SKILL_DEFECT_MARKER), false, 'question prompt carries rules, not the defect library')
})

test('the page can choose between multiple imported skills before reviewing', async () => {
  const { call: multiCall, stateDir: multiStateDir } = await makeSkillInstance(
    'state-multi',
    { reviewSkill: 'review-skill' },
    ['review-skill', 'extra-skill'],
  )
  const before = await multiCall('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(before.status, 200, before.text)
  assert.deepEqual(before.json.skills.items.map((item) => item.name), ['extra-skill', 'review-skill'])
  assert.equal(before.json.skills.root, path.join(multiStateDir, 'skills'))
  assert.equal(before.json.capability.name, 'review-skill')

  // Switching the skill on the page persists the preference and changes the next review.
  const switched = await multiCall('/gitcode-pr-review/review-skill', 'POST', '/gitcode-pr-review/review-skill', { reviewSkill: 'extra-skill' })
  assert.equal(switched.status, 200, switched.text)
  assert.equal(switched.json.capability.name, 'extra-skill')
  const configAfter = await multiCall('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(configAfter.json.reviewSkillPreference, 'extra-skill')
  assert.equal(configAfter.json.capability.name, 'extra-skill')
  const bad = await multiCall('/gitcode-pr-review/review-skill', 'POST', '/gitcode-pr-review/review-skill', { reviewSkill: 'missing-skill' })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error.code, 'skill-not-found')

  const queuedAt = Date.now()
  assert.equal((await multiCall('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec', numbers: [1], force: true,
  })).status, 200)
  await waitForReview(multiCall, queuedAt)
  const record = (await multiCall('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')).json.record
  assert.equal(record.capability.source, 'skill')
  assert.equal(record.capability.name, 'extra-skill')
  assert.equal(record.capability.requested, 'extra-skill')
  assert.deepEqual(record.capability.references, ['references/notes.md'])
  const reviewSystem = seenSystems.at(-1)
  assert.match(reviewSystem, /EXTRA_SKILL_MARKER/)
  assert.match(reviewSystem, /EXTRA_REFERENCE_MARKER/)
  assert.equal(reviewSystem.includes(SKILL_RULES_MARKER), false)

  // Switch back for the next review; the preference is honored over the config default.
  const back = await multiCall('/gitcode-pr-review/review-skill', 'POST', '/gitcode-pr-review/review-skill', { reviewSkill: 'review-skill' })
  assert.equal(back.status, 200, back.text)
  assert.equal(back.json.capability.name, 'review-skill')
})

test('a missing configured skill falls back to an available library skill with a warning', async () => {
  const { call: fallbackCall, stateDir: fallbackStateDir } = await makeSkillInstance('state-skill-missing', { reviewSkill: 'missing-skill' })
  const config = await fallbackCall('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(config.status, 200, config.text)
  assert.equal(config.json.capability.source, 'skill')
  assert.equal(config.json.capability.requested, 'missing-skill')
  assert.equal(config.json.capability.name, 'review-skill')
  assert.equal(config.json.capability.fallbackReason, '未找到 Skill「missing-skill」，已改用「review-skill」')

  const queuedAt = Date.now()
  const started = await fallbackCall('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec',
    numbers: [1],
    force: true,
  })
  assert.equal(started.status, 200, started.text)
  await waitForReview(fallbackCall, queuedAt)
  const record = (await fallbackCall('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')).json.record
  assert.equal(record.capability.source, 'skill')
  assert.equal(record.capability.requested, 'missing-skill')
  assert.equal(record.capability.name, 'review-skill')
  assert.equal(record.capability.fallbackReason, '未找到 Skill「missing-skill」，已改用「review-skill」')
  assert.equal(record.capability.libraryRoot, path.join(fallbackStateDir, 'skills'))
  assert.ok(record.warnings.some((line) => line.includes('检视 Skill：未找到 Skill「missing-skill」，已改用「review-skill」')))
  assert.match(seenSystems.at(-1), new RegExp(SKILL_RULES_MARKER))
})

test('an empty skill library blocks reviews until a folder is imported', async () => {
  const { call: emptyCall } = await makeSkillInstance('state-empty', {}, [])
  const config = await emptyCall('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(config.status, 200, config.text)
  assert.equal(config.json.capability.source, 'none')
  assert.equal(config.json.capability.name, null)
  assert.match(config.json.capability.fallbackReason, /插件 Skill 库为空/)
  assert.deepEqual(config.json.skills.items, [])

  const blocked = await emptyCall('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec', numbers: [1], force: true,
  })
  assert.equal(blocked.status, 400)
  assert.equal(blocked.json.error.code, 'no-skill')
  assert.match(blocked.json.error.message, /插件 Skill 库为空/)

  // A folder without SKILL.md is rejected.
  const badImport = await emptyCall('/gitcode-pr-review/skills/import', 'POST', '/gitcode-pr-review/skills/import', { path: tempRoot })
  assert.equal(badImport.status, 400)
  assert.equal(badImport.json.error.code, 'import-failed')

  // Importing one folder copies it into <stateDir>/skills and selects it.
  const imported = await emptyCall('/gitcode-pr-review/skills/import', 'POST', '/gitcode-pr-review/skills/import', { path: fixtureReviewDir })
  assert.equal(imported.status, 200, imported.text)
  assert.deepEqual(imported.json.imported.map((item) => item.name), ['review-skill'])
  assert.equal(imported.json.reviewSkillPreference, 'review-skill')
  const afterImport = await emptyCall('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.equal(afterImport.json.capability.source, 'skill')
  assert.equal(afterImport.json.capability.name, 'review-skill')
  assert.deepEqual(afterImport.json.skills.items.map((item) => item.name), ['review-skill'])

  const queuedAt = Date.now()
  const started = await emptyCall('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec', numbers: [1], force: true,
  })
  assert.equal(started.status, 200, started.text)
  await waitForReview(emptyCall, queuedAt)
  const record = (await emptyCall('/gitcode-pr-review/review', 'GET', '/gitcode-pr-review/review?repo=Ascend%2Fops-rec&number=1')).json.record
  assert.equal(record.capability.name, 'review-skill')

  // Removing the only skill clears the page preference and blocks reviews again.
  const removed = await emptyCall('/gitcode-pr-review/skills/remove', 'POST', '/gitcode-pr-review/skills/remove', { name: 'review-skill' })
  assert.equal(removed.status, 200, removed.text)
  assert.equal(removed.json.reviewSkillPreference, '')
  assert.equal(removed.json.capability.source, 'none')
  const afterRemove = await emptyCall('/gitcode-pr-review/config', 'GET', '/gitcode-pr-review/config')
  assert.deepEqual(afterRemove.json.skills.items, [])
  const blockedAgain = await emptyCall('/gitcode-pr-review/review', 'POST', '/gitcode-pr-review/review', {
    repo: 'Ascend/ops-rec', numbers: [1], force: true,
  })
  assert.equal(blockedAgain.status, 400)
  assert.equal(blockedAgain.json.error.code, 'no-skill')
  const missingRemove = await emptyCall('/gitcode-pr-review/skills/remove', 'POST', '/gitcode-pr-review/skills/remove', { name: 'review-skill' })
  assert.equal(missingRemove.status, 404)
})

test('the command route parses review and lgtm intentions, repo and PR numbers', async () => {
  const review = await call('/gitcode-pr-review/command', 'POST', '/gitcode-pr-review/command', {
    text: 'ops-rec仓库，检视一下 1、2 等 PR',
    repo: 'Ascend/ops-rec',
  })
  assert.equal(review.status, 200, review.text)
  assert.deepEqual({ intent: review.json.intent, repo: review.json.repo, numbers: review.json.numbers }, {
    intent: 'review', repo: 'Ascend/ops-rec', numbers: [1, 2],
  })

  const lgtm = await call('/gitcode-pr-review/command', 'POST', '/gitcode-pr-review/command', {
    text: 'Ascend/ops-rec 12、34 等 PR 加一下分',
    repo: '',
  })
  assert.equal(lgtm.status, 200, lgtm.text)
  assert.deepEqual({ intent: lgtm.json.intent, repo: lgtm.json.repo, numbers: lgtm.json.numbers }, {
    intent: 'lgtm', repo: 'Ascend/ops-rec', numbers: [12, 34],
  })

  // "1到3" expands to every PR in the inclusive range, not just its endpoints.
  const rangedReview = await call('/gitcode-pr-review/command', 'POST', '/gitcode-pr-review/command', {
    text: 'ops-rec仓库，检视一下 1到3 的所有 PR',
    repo: '',
  })
  assert.equal(rangedReview.status, 200, rangedReview.text)
  assert.equal(rangedReview.json.intent, 'review')
  assert.deepEqual(rangedReview.json.numbers, [1, 2, 3])
  const rangedLgtm = await call('/gitcode-pr-review/command', 'POST', '/gitcode-pr-review/command', {
    text: 'ops-rec仓库 1到2 的所有 pr，都加一下分',
    repo: '',
  })
  assert.equal(rangedLgtm.status, 200, rangedLgtm.text)
  assert.equal(rangedLgtm.json.intent, 'lgtm')
  assert.deepEqual(rangedLgtm.json.numbers, [1, 2])

  // No repository in the sentence: the page's current repo is used.
  const fallback = await call('/gitcode-pr-review/command', 'POST', '/gitcode-pr-review/command', {
    text: '7 8 检视一下',
    repo: 'Ascend/ops-rec',
  })
  assert.equal(fallback.status, 200, fallback.text)
  assert.equal(fallback.json.repo, 'Ascend/ops-rec')
  assert.deepEqual(fallback.json.numbers, [7, 8])

  for (const payload of [
    { text: 'ops-rec 12 检视一下然后加分' },
    { text: 'ops-rec 12 随便说说' },
    { text: 'ops-rec 检视一下' },
    { text: '12 检视一下', repo: '' },
    { text: '' },
  ]) {
    const rejected = await call('/gitcode-pr-review/command', 'POST', '/gitcode-pr-review/command', payload)
    assert.equal(rejected.status, 400, JSON.stringify(payload))
    assert.equal(rejected.json.error.code, 'bad-command')
  }
})

test('加分 posts /lgtm on open PRs, skips duplicates and non-open PRs, and records the state', async () => {
  assert.equal(pr2State, 'merged')
  const diffBefore = postedComments.length
  const prBefore = postedPrComments.length

  const first = await call('/gitcode-pr-review/lgtm', 'POST', '/gitcode-pr-review/lgtm', {
    repo: 'Ascend/ops-rec',
    numbers: [1, 2],
  })
  assert.equal(first.status, 200, first.text)
  const posted = first.json.results.find((item) => item.number === 1)
  assert.equal(posted.status, 'posted')
  assert.ok(posted.commentId !== null && posted.commentId !== undefined, 'the posted comment id is recorded')
  const commentId = posted.commentId
  const skipped = first.json.results.find((item) => item.number === 2)
  assert.equal(skipped.status, 'skipped')
  assert.match(skipped.reason, /已合入/)
  assert.equal(postedPrComments.length, prBefore + 1)
  assert.equal(postedPrComments.at(-1).body, '/lgtm')
  assert.equal(postedPrComments.at(-1).number, 1)
  assert.equal(postedComments.length, diffBefore, 'the ordinary comment is not a diff comment')

  // Running it again finds our own /lgtm comment and does not post a duplicate.
  const second = await call('/gitcode-pr-review/lgtm', 'POST', '/gitcode-pr-review/lgtm', {
    repo: 'Ascend/ops-rec',
    numbers: [1],
  })
  assert.equal(second.status, 200, second.text)
  assert.equal(second.json.results[0].status, 'already')
  assert.equal(second.json.results[0].commentId, commentId)
  assert.equal(postedPrComments.length, prBefore + 1)

  // The state remembers the approval, and the PR list exposes it for the row badge.
  const saved = JSON.parse(await fs.readFile(path.join(mainStateDir, 'state.json'), 'utf8'))
  assert.equal(saved.approvals['Ascend/ops-rec#1'].commentId, commentId)
  assert.equal(saved.approvals['Ascend/ops-rec#1'].status, 'already')
  const list = await call('/gitcode-pr-review/prs', 'GET', '/gitcode-pr-review/prs?repo=Ascend%2Fops-rec')
  const row = list.json.prs.find((item) => item.number === 1)
  assert.equal(row.lgtm.commentId, commentId)
  assert.equal(row.lgtm.status, 'already')

  // Validation errors.
  const empty = await call('/gitcode-pr-review/lgtm', 'POST', '/gitcode-pr-review/lgtm', { repo: 'Ascend/ops-rec', numbers: [] })
  assert.equal(empty.status, 400)
  const wrongRepo = await call('/gitcode-pr-review/lgtm', 'POST', '/gitcode-pr-review/lgtm', { repo: 'not/configured', numbers: [1] })
  assert.equal(wrongRepo.status, 400)
  const tooMany = await call('/gitcode-pr-review/lgtm', 'POST', '/gitcode-pr-review/lgtm', {
    repo: 'Ascend/ops-rec',
    numbers: Array.from({ length: 101 }, (_, index) => index + 1),
  })
  assert.equal(tooMany.status, 400)
})

test('加分 (not the review itself) works even without a review skill, and unknown PRs are reported per PR', async () => {
  const { call: noSkillCall } = await makeSkillInstance('state-noskill-lgtm', {}, [])
  const posted = await noSkillCall('/gitcode-pr-review/lgtm', 'POST', '/gitcode-pr-review/lgtm', {
    repo: 'Ascend/ops-rec', numbers: [1],
  })
  assert.equal(posted.status, 200, posted.text)
  // PR #1 was already approved in the previous test (shared fake server), so it is detected as existing.
  assert.equal(posted.json.results[0].status, 'already')
  // PR #9 does not exist in the fake server: reported as an error, not a false success.
  const missing = await noSkillCall('/gitcode-pr-review/lgtm', 'POST', '/gitcode-pr-review/lgtm', {
    repo: 'Ascend/ops-rec', numbers: [9],
  })
  assert.equal(missing.status, 200, missing.text)
  assert.equal(missing.json.results[0].status, 'error')
  assert.match(missing.json.results[0].message, /unknown GET|not found|404/i)
})
