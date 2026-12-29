/**
 * Host half of the GitCode PR review plugin.
 *
 * Lists open pull requests of the configured repositories, runs a read-only
 * model review over their diff and head files, stores candidate findings as
 * local drafts, answers follow-up challenges, and publishes one confirmed
 * finding as a GitCode inline comment.
 */

import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { importSkillFolders, inspectReviewCapability, listLibrarySkills, removeLibrarySkill } from './capability.js'
import { parseCommand } from './commands.js'
import { createGitCodeClient } from './gitcode.js'
import { applyListQuery, listDateBounds, normalizeListQuery } from './listing.js'
import { resolveCapabilities, resolveSelection } from './model.js'
import {
  askQuestion,
  findDuplicateMatches,
  findPostedInlineComment,
  normalizeBody,
  readExistingDiffComments,
  runReview,
  toCommentBody,
  validateComment,
} from './review.js'
import { computeStats } from './stats.js'
import { contextFileName, createStore } from './store.js'
import { createTokenProvider } from './tokens.js'

export const name = 'gitcode-pr-review'
export const inject = ['webServer', 'connection', 'llm']

const PREFIX = '/gitcode-pr-review'
const DEFAULT_REPOS = Object.freeze(['Ascend/fbgemm-ascend', 'Ascend/ops-rec', 'Ascend/RecSDK'])
// Where local clones are looked up when the profile does not configure
// `localRepoRoots`: <root>/<name> or <root>/<name>-clone.
const DEFAULT_LOCAL_REPO_ROOTS = Object.freeze([path.join(os.homedir(), 'lrh', '01_code', '05_review', '01_pull_code')])
const DEFAULT_API_BASE = 'https://api.gitcode.com/api/v5'
const JOB_RETENTION_MS = 30 * 60 * 1000
const PUBLISH_UNCERTAIN_COOLDOWN_MS = 15_000
const MAX_REVIEW_FAILURES = 50
const TRACKED_PR_LIMIT = 50
const MERGED_LIST_PAGES = 2
const PR_LIST_TTL_MS = 5 * 60_000

function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2))
  return value
}

function clampInteger(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

export function normalizeSettings(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const repos = Array.isArray(input.repos)
    ? [...new Set(input.repos
      .filter((repo) => typeof repo === 'string')
      .map((repo) => repo.trim())
      .filter((repo) => /^[^/\s]+\/[^/\s]+$/.test(repo)))]
    : []
  const apiBase = typeof input.apiBase === 'string' && /^https?:\/\//i.test(input.apiBase.trim())
    ? input.apiBase.trim().replace(/\/+$/, '')
    : DEFAULT_API_BASE
  const stateDir = typeof input.stateDir === 'string' && input.stateDir.trim() !== ''
    ? expandHome(input.stateDir.trim())
    : path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'gitcode-pr-review')
  const localRepoRoots = Array.isArray(input.localRepoRoots)
    ? [...new Set(input.localRepoRoots
      .filter((value) => typeof value === 'string')
      .map((value) => expandHome(value.trim()))
      .filter((value) => value !== ''))]
    : [...DEFAULT_LOCAL_REPO_ROOTS]
  const budgetKeys = ['maxTotalDiffChars', 'maxDiffCharsPerFile', 'maxTotalFileContextChars', 'maxFileContextChars', 'maxProjectContextChars']
  const budgetOverrides = {}
  for (const key of budgetKeys) {
    budgetOverrides[key] = input[key] !== undefined && input[key] !== null && input[key] !== ''
  }
  const localRepos = {}
  if (input.localRepos !== null && typeof input.localRepos === 'object' && !Array.isArray(input.localRepos)) {
    for (const [repo, value] of Object.entries(input.localRepos)) {
      if (typeof repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(repo) || typeof value !== 'string' || value.trim() === '') continue
      localRepos[repo] = expandHome(value.trim())
    }
  }
  return {
    repos: repos.length > 0 ? repos : [...DEFAULT_REPOS],
    apiBase,
    tokenEnv: typeof input.tokenEnv === 'string' && input.tokenEnv.trim() !== '' ? input.tokenEnv.trim() : 'GITCODE_TOKEN',
    tokenFile: typeof input.tokenFile === 'string' ? input.tokenFile.trim() : '',
    provider: typeof input.provider === 'string' ? input.provider.trim() : '',
    model: typeof input.model === 'string' ? input.model.trim() : '',
    reasoningEffort: typeof input.reasoningEffort === 'string' ? input.reasoningEffort.trim() : '',
    stateDir,
    concurrency: clampInteger(input.concurrency, 2, 1, 4),
    maxFindings: clampInteger(input.maxFindings, 15, 1, 30),
    // Unset by default: the model uses its own output limit instead of a cap
    // that a reasoning model can spend entirely before it writes any answer.
    maxTokens: input.maxTokens === undefined || input.maxTokens === null || input.maxTokens === '' ||
      Number(input.maxTokens) <= 0
      ? undefined
      : clampInteger(input.maxTokens, 16_000, 1_000, 200_000),
    // A large pull request can keep a reasoning model busy for more than ten
    // minutes (measured: about 11 minutes for a 106k-character context), and
    // the job runs in the background, so the default waits rather than failing.
    reviewTimeoutMs: clampInteger(input.reviewTimeoutMs, 1_200_000, 30_000, 3_600_000),
    questionTimeoutMs: clampInteger(input.questionTimeoutMs, 600_000, 30_000, 1_800_000),
    apiTimeoutMs: clampInteger(input.apiTimeoutMs, 30_000, 5_000, 120_000),
    // Static fallbacks for a model whose contextWindow is unknown; when it is
    // known, autoBudgetSettings derives these from the window instead.
    maxDiffCharsPerFile: clampInteger(input.maxDiffCharsPerFile, 40_000, 2_000, 100_000),
    maxTotalDiffChars: clampInteger(input.maxTotalDiffChars, 120_000, 5_000, 400_000),
    maxFileContextChars: clampInteger(input.maxFileContextChars, 20_000, 2_000, 200_000),
    maxTotalFileContextChars: clampInteger(input.maxTotalFileContextChars, 60_000, 5_000, 400_000),
    budgetOverrides,
    maxReviewCalls: clampInteger(input.maxReviewCalls, 8, 1, 40),
    maxContextFiles: clampInteger(input.maxContextFiles, 40, 1, 100),
    maxExistingComments: clampInteger(input.maxExistingComments, 60, 0, 200),
    questionContextChars: clampInteger(input.questionContextChars, 200_000, 20_000, 600_000),
    // Local clones for project-wide convention/context checks; configured
    // explicitly (localRepos) or discovered under localRepoRoots.
    localRepoRoots,
    localRepos,
    maxProjectContextChars: clampInteger(input.maxProjectContextChars, 18_000, 2_000, 100_000),
    projectSearchTerms: clampInteger(input.projectSearchTerms, 6, 1, 12),
    // Global review capability: empty means the built-in prompt bundle; a name
    // means use that DSH skill (ctx.skills) as the review rules.
    reviewSkill: typeof input.reviewSkill === 'string' ? input.reviewSkill.trim().slice(0, 120) : '',
    reviewSkillReferences: Array.isArray(input.reviewSkillReferences)
      ? input.reviewSkillReferences.filter((value) => typeof value === 'string' && value.trim() !== '').map((value) => value.trim().slice(0, 300))
      : [],
  }
}

function parseRepo(value) {
  if (typeof value !== 'string') return null
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(value.trim())
  if (match === null) return null
  return { owner: match[1], name: match[2] }
}

class HttpError extends Error {
  constructor(status, code, message, data = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.data = data
  }
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

function sendJson(res, status, payload) {
  res.statusCode = status
  for (const [key, value] of Object.entries(JSON_HEADERS)) res.setHeader(key, value)
  res.end(JSON.stringify(payload))
}

function sendError(res, error) {
  if (error instanceof HttpError) {
    sendJson(res, error.status, {
      ok: false,
      error: { code: error.code, message: error.message, ...error.data },
    })
    return
  }
  const status = error?.code === 'unauthenticated' || error?.code === 'forbidden' ? 400
    : error?.code === 'not-found' ? 404
      : error?.code === 'rate-limited' ? 429
        : error?.code === 'timeout' ? 504
          : error?.code === 'network' || error?.code === 'server' ? 502
            : error?.code === 'no-model' ? 400
              : error?.code === 'aborted' ? 499
                : 500
  sendJson(res, status, {
    ok: false,
    error: {
      code: typeof error?.code === 'string' ? error.code : 'internal',
      message: error instanceof Error ? error.message : String(error),
    },
  })
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new HttpError(413, 'body-too-large', '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const value = text.trim() === '' ? {} : JSON.parse(text)
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          reject(new HttpError(400, 'bad-request', '请求体必须是 JSON 对象'))
          return
        }
        resolve(value)
      } catch {
        reject(new HttpError(400, 'bad-request', '请求体不是合法 JSON'))
      }
    })
    req.on('error', (error) => reject(error))
  })
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = []
  for (let index = 0; index < Math.min(limit, items.length); index += 1) {
    runners.push((async () => {
      while (true) {
        const current = next
        next += 1
        if (current >= items.length) return
        results[current] = await worker(items[current], current)
      }
    })())
  }
  await Promise.all(runners)
  return results
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('请求已取消'))
      return
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('请求已取消'))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function apply(ctx, rawConfig = {}) {
  const settings = normalizeSettings(rawConfig)
  let logger = null
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger(name) : null
  } catch {
    logger = null
  }
  const safeLog = (level, ...args) => {
    try {
      if (logger && typeof logger[level] === 'function') logger[level](...args)
      else if (level === 'warn' || level === 'error') console.warn(`[${name}]`, ...args)
    } catch {
      // The context that owned the logger may already be disposed.
    }
  }

  const tokenProvider = createTokenProvider({
    tokenEnv: settings.tokenEnv,
    tokenFile: settings.tokenFile,
  })
  const store = createStore({ dir: settings.stateDir, warn: (message) => safeLog('warn', message) })

  /**
   * The model chosen on the page, or null to follow the DSH default. A page
   * choice wins over the plugin row's provider/model, which wins over the
   * DSH default.
   */
  let modelPreference = null
  let skillPreference = ''
  let gitCodeUserCache = null
  const preferenceReady = store.read().then((state) => {
    const savedSkill = state.preferences?.reviewSkill
    if (typeof savedSkill === 'string' && savedSkill.trim() !== '') skillPreference = savedSkill.trim()
    const saved = state.preferences?.model
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return
    if (saved.followDefault === true) {
      modelPreference = { followDefault: true }
      return
    }
    if (typeof saved.provider === 'string' && saved.provider !== '' &&
        typeof saved.model === 'string' && saved.model !== '') {
      modelPreference = {
        provider: saved.provider,
        model: saved.model,
        ...(typeof saved.reasoningEffort === 'string' && saved.reasoningEffort !== ''
          ? { reasoningEffort: saved.reasoningEffort }
          : {}),
      }
    }
  }).catch(() => {
    // A state file that cannot be read leaves the review model on its default.
  })

  function effectiveSettings() {
    const withSkill = { ...settings, reviewSkillPreference: skillPreference }
    if (modelPreference === null) return withSkill
    if (modelPreference.followDefault === true) {
      return { ...withSkill, provider: '', model: '', reasoningEffort: '', modelSource: 'default' }
    }
    return {
      ...withSkill,
      provider: modelPreference.provider,
      model: modelPreference.model,
      reasoningEffort: modelPreference.reasoningEffort || '',
      modelSource: 'preference',
    }
  }

  /** Which directory-picker backend the host offers, or null when there is none. */
  function directoryPickerKind() {
    try {
      const picker = typeof ctx.get === 'function' ? ctx.get('directoryPicker') : null
      if (picker === null || picker === undefined || typeof picker.capability !== 'function') return null
      const capability = picker.capability()
      return capability !== null && typeof capability === 'object' && typeof capability.kind === 'string' ? capability.kind : null
    } catch {
      return null
    }
  }

  /** The token's GitCode account, cached so /lgtm can skip its own comments. */
  async function currentGitCodeUser(client) {
    if (gitCodeUserCache === null) {
      gitCodeUserCache = client.getCurrentUser()
        .then((user) => ({
          id: user !== null && typeof user === 'object' && user.id !== undefined && user.id !== null ? String(user.id) : '',
          login: user !== null && typeof user === 'object' && typeof user.login === 'string' ? user.login : '',
        }))
        .catch((error) => {
          gitCodeUserCache = null
          throw error
        })
    }
    return gitCodeUserCache
  }

  /** repo#number → job. Active jobs are never pruned. */
  const jobs = new Map()
  /** repo#number → { at, pull } for reviewed pull requests outside the open list. */
  const pullStateCache = new Map()
  /** repo|state|field|from|to → { at, pulls }: raw GitCode lists, cached briefly. */
  const pullListCache = new Map()
  /** In-flight list reads, shared by a switch and the background warm-up. */
  const pullListInFlight = new Map()
  /** repo|field|from|to currently being warmed in the background. */
  const prefetching = new Set()
  const queue = []
  const controllers = new Map()
  const publishing = new Set()
  const questioning = new Set()
  let activeJobs = 0
  let disposed = false

  const repoKey = (repo, number) => `${repo}#${number}`

  function reviewActiveFor(key) {
    const job = jobs.get(key)
    return job !== undefined && (job.status === 'queued' || job.status === 'running')
  }

  function publishingFor(repo, number) {
    const prefix = `${repoKey(repo, number)}#`
    for (const key of publishing) {
      if (key.startsWith(prefix)) return true
    }
    return false
  }

  function questioningFor(repo, number) {
    const prefix = `${repoKey(repo, number)}#`
    for (const key of questioning) {
      if (key.startsWith(prefix)) return true
    }
    return false
  }

  function assertConfiguredRepo(repo) {
    if (typeof repo !== 'string' || !settings.repos.includes(repo)) {
      throw new HttpError(400, 'unknown-repo', '仓库不在插件配置的 repos 列表中')
    }
    const parsed = parseRepo(repo)
    if (parsed === null) throw new HttpError(400, 'bad-repo', '仓库格式必须为 owner/repo')
    return parsed
  }

  function credentialsService() {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
      return service !== undefined && service !== null && typeof service.resolve === 'function' ? service : null
    } catch {
      return null
    }
  }

  function configEditor() {
    try {
      const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
      const entry = ctx.fiber && ctx.fiber.entry ? ctx.fiber.entry : null
      if (editor === undefined || editor === null || typeof editor.edit !== 'function' || entry === null) return null
      return { editor, entry }
    } catch {
      return null
    }
  }

  /**
   * The GitCode token: the DSH credential store first (what the settings
   * dialog writes), then the ambient layers (process environment, token file,
   * login shell).
   */
  async function resolveToken(options = {}) {
    const credentials = credentialsService()
    if (credentials !== null) {
      try {
        const resolved = await credentials.resolve(settings.tokenEnv)
        if (resolved !== undefined && resolved !== null && typeof resolved.value === 'string' && resolved.value.trim() !== '') {
          return { token: resolved.value.trim(), source: resolved.source || 'credentials' }
        }
      } catch {
        // An unusable credential service must not hide the ambient token.
      }
    }
    return tokenProvider.resolve(options)
  }

  /** What the settings dialog shows about the token; never the token itself. */
  async function describeToken(options = {}) {
    const token = await resolveToken(options)
    const info = { present: token !== null, source: token?.source || null, writable: false, masked: null, managed: false }
    const credentials = credentialsService()
    if (credentials !== null && typeof credentials.describe === 'function') {
      try {
        const described = await credentials.describe(settings.tokenEnv)
        info.managed = true
        info.writable = described?.writable === true && typeof credentials.set === 'function'
        if (typeof described?.masked === 'string' && described.masked !== '') info.masked = described.masked
        if (info.source === null && typeof described?.source === 'string') info.source = described.source
        if (described?.configured === true) info.present = true
      } catch {
        // The description is supplementary; presence still comes from the lookup.
      }
    }
    return info
  }

  async function clientFor() {
    const token = await resolveToken()
    if (token === null) {
      throw new HttpError(
        400,
        'no-token',
        '未找到 GitCode 访问令牌。点右上角「设置」填入令牌（需要 PR 读取和评论写入权限），或在 shell 配置中 export GITCODE_TOKEN=... 后点击刷新。',
      )
    }
    return createGitCodeClient({
      token: token.token,
      apiBase: settings.apiBase,
      timeoutMs: settings.apiTimeoutMs,
    })
  }

  /** Remember that a state check found the pull request merged or closed. */
  async function markPrState(key, prState) {
    await store.mutate((current) => {
      const record = current.reviews[key]
      if (record === undefined) return
      record.prState = prState
      record.stateCheckedAt = new Date().toISOString()
    })
  }

  function pruneJobs(now = Date.now()) {
    for (const [key, job] of jobs) {
      if (job.status === 'queued' || job.status === 'running') continue
      const stamp = job.finishedAt || job.queuedAt || 0
      if (now - stamp > JOB_RETENTION_MS) jobs.delete(key)
    }
  }

  function jobsView(repo) {
    pruneJobs()
    return [...jobs.values()]
      .filter((job) => job.repo === repo)
      .sort((left, right) => (left.queuedAt || 0) - (right.queuedAt || 0))
      .map((job) => ({
        key: job.key,
        repo: job.repo,
        number: job.number,
        title: job.title || '',
        status: job.status,
        stage: job.stage,
        message: job.message,
        force: job.force === true,
        queuedAt: job.queuedAt,
        startedAt: job.startedAt || null,
        finishedAt: job.finishedAt || null,
      }))
  }

  async function updateFinding(key, findingId, change) {
    let updated = null
    await store.mutate((current) => {
      const record = current.reviews[key]
      const finding = record && Array.isArray(record.findings)
        ? record.findings.find((item) => item.id === findingId)
        : null
      if (record === undefined || finding === undefined) {
        throw new HttpError(409, 'review-changed', '检视记录已更新或该意见已不存在，请刷新后重试')
      }
      change(finding, record)
      updated = finding
    })
    return updated
  }

  async function markPublished(key, findingId, note, body) {
    return updateFinding(key, findingId, (finding) => {
      finding.status = 'published'
      finding.noteId = note ? note.id : null
      finding.discussionId = note ? (note.discussionId || null) : null
      finding.publishedAt = new Date().toISOString()
      finding.publishedBody = body
      finding.lastAttemptAt = new Date().toISOString()
      finding.lastError = null
    })
  }

  async function markUnknown(key, findingId, message) {
    return updateFinding(key, findingId, (finding) => {
      finding.status = 'unknown'
      finding.lastAttemptAt = new Date().toISOString()
      finding.lastError = message
    })
  }

  async function runJob(job) {
    const { repo, number } = job
    const key = job.key
    const parsed = parseRepo(repo)
    const controller = new AbortController()
    controllers.set(key, controller)
    job.status = 'running'
    job.startedAt = Date.now()
    job.stage = '读取 PR 信息'
    job.message = ''
    try {
      const client = await clientFor()
      const pull = await client.getPull(parsed.owner, parsed.name, number, controller.signal)
      if (disposed) return
      job.title = typeof pull?.title === 'string' ? pull.title : ''
      if (pull?.state !== 'open') {
        job.status = 'skipped'
        job.stage = '已跳过'
        job.message = 'PR 已关闭或已合并，跳过检视'
        return
      }
      const headSha = pull?.head?.sha
      if (typeof headSha !== 'string' || headSha === '') throw new Error('PR 缺少 head commit')
      if (!job.force) {
        const state = await store.read()
        const current = state.reviews[key]
        if (current && current.headSha === headSha) {
          job.status = 'skipped'
          job.stage = '已跳过'
          job.message = '该提交已有检视结果，跳过；如需重检请使用「重新检视」'
          return
        }
      }
      job.stage = '准备上下文'
      const lessonState = await store.read()
      const lessons = Array.isArray(lessonState.lessons) ? lessonState.lessons : []
      const result = await runReview({
        ctx,
        client,
        settings: effectiveSettings(),
        owner: parsed.owner,
        name: parsed.name,
        number,
        pull,
        signal: controller.signal,
        lessons,
        onProgress: (stage) => {
          if (!disposed) job.stage = stage
        },
      })
      if (disposed) return
      const contextFile = contextFileName(repo, number, headSha)
      await store.writeContext(contextFile, result.contextText)
      let selection = null
      try {
        selection = resolveSelection(ctx, effectiveSettings())
      } catch {
        selection = null
      }
      const record = {
        repo,
        number,
        title: typeof pull.title === 'string' ? pull.title : '',
        webUrl: `https://gitcode.com/${repo}/pull/${number}`,
        author: pull?.user?.login || pull?.user?.name || '',
        state: pull.state,
        draft: pull.draft === true,
        headSha,
        baseSha: pull?.base?.sha || '',
        baseRef: pull?.base?.ref || '',
        headRef: pull?.head?.ref || '',
        reviewedAt: new Date().toISOString(),
        model: result.model
          ? `${result.model.provider}/${result.model.model}`
          : selection === null ? '' : `${selection.provider}/${selection.model}`,
        modelDetail: result.model || null,
        additions: Number(result.additions) || Number(pull.added_lines) || 0,
        deletions: Number(result.deletions) || Number(pull.removed_lines) || 0,
        files: Number(result.fileCount) || 0,
        reviewedFiles: Number(result.reviewedFiles) || 0,
        reviewedAdditions: Number(result.reviewedAdditions) || 0,
        reviewedDeletions: Number(result.reviewedDeletions) || 0,
        durationMs: Math.max(0, Date.now() - job.startedAt),
        scale: result.scale,
        attempts: result.attempts,
        summary: result.summary,
        verified: result.verified,
        warnings: result.warnings,
        findings: result.findings,
        contextFile,
        contextChars: result.contextChars,
        omitted: result.omitted,
        truncatedDiffs: result.truncatedDiffs || [],
        batches: Array.isArray(result.batches) ? result.batches : [],
        batchMode: result.batchMode === true,
        finishKind: result.finishKind,
        capability: result.capability || null,
      }
      await store.mutate((current) => {
        current.reviews[key] = record
      })
      job.status = 'done'
      job.stage = '完成'
      job.message = `发现 ${record.findings.length} 条候选意见`
      safeLog('info', 'review done for %s PR #%d: %d findings', repo, number, record.findings.length)
    } catch (error) {
      if (disposed) return
      const failedStage = job.stage
      job.status = 'error'
      job.stage = '失败'
      job.message = errorMessage(error)
      safeLog('warn', 'review failed for %s PR #%d: %s', repo, number, job.message)
      try {
        let model = ''
        try {
          const selection = resolveSelection(ctx, effectiveSettings())
          model = `${selection.provider}/${selection.model}`
        } catch {
          model = ''
        }
        await store.mutate((current) => {
          if (!Array.isArray(current.failures)) current.failures = []
          current.failures.push({
            at: new Date().toISOString(),
            repo,
            number,
            title: job.title || '',
            stage: failedStage,
            code: typeof error?.code === 'string' ? error.code : 'error',
            message: job.message.slice(0, 2000),
            detail: typeof error?.detail === 'string' ? error.detail.slice(0, 2000) : '',
            model,
            attempts: Array.isArray(error?.attempts) ? error.attempts : [],
            durationMs: Math.max(0, Date.now() - job.startedAt),
          })
          if (current.failures.length > MAX_REVIEW_FAILURES) {
            current.failures.splice(0, current.failures.length - MAX_REVIEW_FAILURES)
          }
        })
      } catch (logError) {
        safeLog('warn', 'could not record the review failure: %s', errorMessage(logError))
      }
    } finally {
      controllers.delete(key)
      job.finishedAt = Date.now()
    }
  }

  function pumpQueue() {
    if (disposed) return
    while (activeJobs < settings.concurrency && queue.length > 0) {
      const job = queue.shift()
      activeJobs += 1
      runJob(job)
        .catch((error) => {
          job.status = 'error'
          job.stage = '失败'
          job.message = errorMessage(error)
        })
        .finally(() => {
          activeJobs -= 1
          pumpQueue()
        })
    }
  }

  function enqueueReview(repo, number, force) {
    const key = repoKey(repo, number)
    const existing = jobs.get(key)
    if (existing && (existing.status === 'queued' || existing.status === 'running')) {
      return { started: false, reason: 'running' }
    }
    const job = {
      key,
      repo,
      number,
      title: '',
      force: force === true,
      status: 'queued',
      stage: '排队中',
      message: '',
      queuedAt: Date.now(),
      startedAt: null,
      finishedAt: null,
    }
    jobs.set(key, job)
    queue.push(job)
    pumpQueue()
    return { started: true }
  }

  function normalizeNumbers(value) {
    if (!Array.isArray(value) || value.length === 0) {
      throw new HttpError(400, 'bad-numbers', 'numbers 必须是非空数组')
    }
    const numbers = [...new Set(value.map((item) => Number(item)))]
      .filter((item) => Number.isInteger(item) && item > 0)
    if (numbers.length === 0) throw new HttpError(400, 'bad-numbers', 'numbers 中没有合法的 PR 编号')
    if (numbers.length > 100) throw new HttpError(400, 'too-many', '一次最多检视 100 个 PR')
    return numbers
  }

  /** Queue reviews for one repository; shared by the page and the agent tool. */
  async function startReviews(repo, numbers, force) {
    assertConfiguredRepo(repo)
    await preferenceReady
    await clientFor()
    try {
      resolveSelection(ctx, effectiveSettings())
    } catch (error) {
      throw new HttpError(400, error?.code || 'no-model', errorMessage(error))
    }
    const capability = await inspectReviewCapability({ settings: effectiveSettings() })
    if (capability.source !== 'skill') {
      throw new HttpError(400, 'no-skill', capability.fallbackReason || '还没有可用的检视 Skill，请先在「设置」里通过文件夹选择添加 Skill。')
    }
    const started = []
    const skipped = []
    for (const number of numbers) {
      if (publishingFor(repo, number)) {
        skipped.push({ number, reason: 'publishing' })
        continue
      }
      if (questioningFor(repo, number)) {
        skipped.push({ number, reason: 'questioning' })
        continue
      }
      const outcome = enqueueReview(repo, number, force)
      if (outcome.started) started.push(number)
      else skipped.push({ number, reason: outcome.reason })
    }
    return { started, skipped }
  }

  const rejectionOf = (request, peer) => {
    if (peer?.principal !== undefined) return undefined
    const admission = ctx.connection.admit(request)
    return admission.peer === undefined ? admission.rejection ?? 403 : undefined
  }

  const route = (routePath, methods, label, handler) => ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: routePath,
      handler: async (req, res, peer) => {
        const rejection = rejectionOf(req, peer)
        if (rejection !== undefined) {
          res.statusCode = rejection
          res.end()
          return
        }
        if (!methods.includes(req.method)) {
          res.statusCode = 405
          res.setHeader('allow', methods.join(', '))
          res.end()
          return
        }
        try {
          await handler(req, res)
        } catch (error) {
          if (error?.code === 'aborted' && error?.message === '请求已取消') {
            sendError(res, new HttpError(499, 'aborted', '请求已取消'))
            return
          }
          sendError(res, error)
        }
      },
    }),
    label,
  )

  /* ------------------------------------------------------------------ routes */

  route(`${PREFIX}/config`, ['GET'], 'gitcode-pr-review: config', async (req, res) => {
    pruneJobs()
    await preferenceReady
    const url = new URL(req.url, 'http://localhost')
    const token = await describeToken({ force: url.searchParams.get('refresh') === '1' })
    let selection = null
    let modelError = null
    try {
      selection = resolveSelection(ctx, effectiveSettings())
    } catch (error) {
      modelError = errorMessage(error)
    }
    const capabilities = selection === null ? null : await resolveCapabilities(ctx, selection)
    const capability = await inspectReviewCapability({ settings: effectiveSettings() })
    const skills = await listLibrarySkills(settings)
    sendJson(res, 200, {
      ok: true,
      repos: settings.repos,
      token,
      canSaveRepos: configEditor() !== null,
      reviewSkill: settings.reviewSkill,
      reviewSkillPreference: skillPreference,
      capability,
      skills,
      picker: directoryPickerKind(),
      model: selection === null ? null : {
        provider: selection.provider,
        model: selection.model,
        source: selection.source,
        reasoningEffort: selection.reasoningEffort || null,
        contextWindow: capabilities === null ? null : capabilities.contextWindow,
        defaultMaxTokens: capabilities === null ? null : capabilities.defaultMaxTokens,
      },
      modelError,
      maxFindings: settings.maxFindings,
      concurrency: settings.concurrency,
      maxTokens: settings.maxTokens ?? null,
      stateDir: settings.stateDir,
    })
  })

  route(`${PREFIX}/settings`, ['POST'], 'gitcode-pr-review: save settings', async (req, res) => {
    const body = await readJsonBody(req)
    const hasRepos = body.repos !== undefined
    const hasSkill = body.reviewSkill !== undefined
    if (!hasRepos && !hasSkill) throw new HttpError(400, 'bad-settings', '没有要保存的配置')
    const patch = {}
    if (hasRepos) {
      if (!Array.isArray(body.repos)) throw new HttpError(400, 'bad-repos', 'repos 必须是数组')
      const repos = [...new Set(body.repos
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => /^[^/\s]+\/[^/\s]+$/.test(item)))]
      if (repos.length === 0) throw new HttpError(400, 'bad-repos', '至少保留一个仓库，格式为 owner/repo')
      if (repos.length > 50) throw new HttpError(400, 'bad-repos', '最多配置 50 个仓库')
      patch.repos = repos
    }
    if (hasSkill) {
      if (typeof body.reviewSkill !== 'string') throw new HttpError(400, 'bad-skill', 'reviewSkill 必须是字符串')
      const reviewSkill = body.reviewSkill.trim()
      if (reviewSkill !== '') {
        if (!/^[a-z0-9][a-z0-9-]{0,119}$/.test(reviewSkill)) {
          throw new HttpError(400, 'bad-skill', 'Skill 名称只能是字母、数字和连字符（如 review-skill）')
        }
        const library = await listLibrarySkills(settings)
        if (!library.items.some((item) => item.name === reviewSkill)) {
          throw new HttpError(
            400,
            'skill-not-found',
            `Skill「${reviewSkill}」不在插件 Skill 库中。请先在「设置」里通过文件夹选择添加该 Skill，或把 Skill 目录放到 ${library.root} 下。`,
          )
        }
      }
      patch.reviewSkill = reviewSkill
    }
    const target = configEditor()
    if (target === null) {
      throw new HttpError(400, 'no-config-editor', '当前 DSH 不支持在页面保存插件配置，请直接编辑 profile 补丁里的 gitcode-pr-review 行。')
    }
    try {
      await target.editor.edit(target.entry, (current) => ({
        ...(current !== null && typeof current === 'object' && !Array.isArray(current) ? current : {}),
        ...patch,
      }))
    } catch (error) {
      throw new HttpError(400, 'settings-rejected', `保存配置失败：${errorMessage(error)}`)
    }
    sendJson(res, 200, { ok: true, ...patch, reloaded: true })
  })

  route(`${PREFIX}/review-skill`, ['POST'], 'gitcode-pr-review: choose review skill', async (req, res) => {
    const body = await readJsonBody(req)
    if (typeof body.reviewSkill !== 'string') throw new HttpError(400, 'bad-skill', 'reviewSkill 必须是字符串')
    const reviewSkill = body.reviewSkill.trim()
    await preferenceReady
    if (reviewSkill !== '') {
      const library = await listLibrarySkills(settings)
      if (!library.items.some((item) => item.name === reviewSkill)) {
        throw new HttpError(400, 'skill-not-found', `Skill「${reviewSkill}」不在插件 Skill 库中，请先在「设置」里添加。`)
      }
    }
    await store.mutate((current) => {
      if (current.preferences === null || typeof current.preferences !== 'object' || Array.isArray(current.preferences)) {
        current.preferences = {}
      }
      if (reviewSkill === '') delete current.preferences.reviewSkill
      else current.preferences.reviewSkill = reviewSkill
    })
    skillPreference = reviewSkill
    const capability = await inspectReviewCapability({ settings: effectiveSettings() })
    sendJson(res, 200, { ok: true, reviewSkill, capability })
  })

  route(`${PREFIX}/skills/import`, ['POST'], 'gitcode-pr-review: import skill folder', async (req, res) => {
    const body = await readJsonBody(req)
    let sourcePath = typeof body.path === 'string' && body.path.trim() !== '' ? body.path.trim() : ''
    if (sourcePath === '') {
      let picker = null
      try {
        picker = typeof ctx.get === 'function' ? ctx.get('directoryPicker') : undefined
      } catch {
        picker = null
      }
      let capability = null
      try {
        capability = picker !== null && picker !== undefined && typeof picker.capability === 'function' ? picker.capability() : null
      } catch {
        capability = null
      }
      if (capability === null || capability.kind !== 'native' || typeof capability.pick !== 'function') {
        throw new HttpError(400, 'no-directory-picker', '当前 DSH 环境没有原生文件夹选择器，无法弹出选择框；请手动把 Skill 目录复制到插件的 Skill 库目录后再刷新。')
      }
      let chosen = null
      try {
        chosen = await capability.pick(new AbortController().signal)
      } catch (error) {
        throw new HttpError(400, 'picker-failed', `打开文件夹选择器失败：${errorMessage(error)}`)
      }
      if (chosen === null || chosen === undefined || String(chosen).trim() === '') {
        sendJson(res, 200, { ok: true, cancelled: true })
        return
      }
      sourcePath = String(chosen)
    }
    let result
    try {
      result = await importSkillFolders({ settings, sourcePath })
    } catch (error) {
      throw new HttpError(400, 'import-failed', errorMessage(error))
    }
    if (result.imported.length === 0) {
      throw new HttpError(400, 'import-failed', result.errors.join('；') || '没有导入任何 Skill')
    }
    await preferenceReady
    // When the page has no selection yet, remember the first imported skill so
    // the header picker shows an explicit choice.
    if (skillPreference === '') {
      const first = result.imported[0].name
      await store.mutate((current) => {
        if (current.preferences === null || typeof current.preferences !== 'object' || Array.isArray(current.preferences)) {
          current.preferences = {}
        }
        current.preferences.reviewSkill = first
      })
      skillPreference = first
    }
    sendJson(res, 200, {
      ok: true,
      cancelled: false,
      sourcePath: result.sourcePath,
      imported: result.imported,
      errors: result.errors,
      libraryRoot: result.libraryRoot,
      reviewSkillPreference: skillPreference,
    })
  })

  route(`${PREFIX}/skills/remove`, ['POST'], 'gitcode-pr-review: remove skill', async (req, res) => {
    const body = await readJsonBody(req)
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    let result
    try {
      result = await removeLibrarySkill({ settings, name })
    } catch (error) {
      throw new HttpError(400, 'remove-failed', errorMessage(error))
    }
    if (!result.removed) throw new HttpError(404, 'skill-not-found', `Skill「${name}」不存在`)
    await preferenceReady
    if (skillPreference === name) {
      skillPreference = ''
      await store.mutate((current) => {
        if (current.preferences !== null && typeof current.preferences === 'object' && !Array.isArray(current.preferences)) {
          delete current.preferences.reviewSkill
        }
      })
    }
    const capability = await inspectReviewCapability({ settings: effectiveSettings() })
    sendJson(res, 200, { ok: true, removed: name, reviewSkillPreference: skillPreference, capability })
  })

  route(`${PREFIX}/command`, ['POST'], 'gitcode-pr-review: parse natural-language command', async (req, res) => {
    const body = await readJsonBody(req)
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (text === '') throw new HttpError(400, 'bad-command', '请输入指令')
    if (text.length > 500) throw new HttpError(400, 'bad-command', '指令过长，请控制在 500 字以内')
    const parsed = parseCommand(text, {
      repos: settings.repos,
      fallbackRepo: typeof body.repo === 'string' ? body.repo : '',
    })
    if (!parsed.ok) throw new HttpError(400, 'bad-command', parsed.error)
    sendJson(res, 200, { ok: true, intent: parsed.intent, repo: parsed.repo, numbers: parsed.numbers })
  })

  route(`${PREFIX}/lgtm`, ['POST'], 'gitcode-pr-review: post /lgtm comments', async (req, res) => {
    const body = await readJsonBody(req)
    const repo = typeof body.repo === 'string' ? body.repo : ''
    const parsed = assertConfiguredRepo(repo)
    const numbers = [...new Set((Array.isArray(body.numbers) ? body.numbers : [])
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0))]
    if (numbers.length === 0) throw new HttpError(400, 'bad-numbers', '至少选择一个 PR')
    if (numbers.length > 100) throw new HttpError(400, 'bad-numbers', '一次最多给 100 个 PR 加分')
    const client = await clientFor()
    let me
    try {
      me = await currentGitCodeUser(client)
    } catch (error) {
      throw new HttpError(400, 'lgtm-user-unavailable', `无法读取当前 GitCode 账号信息，未发送 /lgtm：${errorMessage(error)}`)
    }
    const matchesMe = (comment) => {
      const user = comment !== null && typeof comment === 'object' ? comment.user : null
      if (user === null || typeof user !== 'object') return false
      if (me.id !== '' && user.id !== undefined && user.id !== null && String(user.id) === me.id) return true
      return me.login !== '' && typeof user.login === 'string' && user.login.toLowerCase() === me.login.toLowerCase()
    }
    const results = await mapLimit(numbers, 3, async (number) => {
      try {
        const pull = await client.getPull(parsed.owner, parsed.name, number)
        const prState = pull?.state
        if (prState !== 'open') {
          return { number, status: 'skipped', reason: prState === 'merged' ? 'PR 已合入' : 'PR 已关闭' }
        }
        const headSha = typeof pull?.head?.sha === 'string' ? pull.head.sha : ''
        const comments = await client.listComments(parsed.owner, parsed.name, number)
        const own = comments.find((comment) => comment !== null && typeof comment === 'object' &&
          comment.comment_type === 'pr_comment' && normalizeBody(comment.body).toLowerCase() === '/lgtm' && matchesMe(comment))
        if (own !== undefined) {
          return {
            number,
            status: 'already',
            commentId: own.id !== undefined && own.id !== null ? String(own.id) : null,
            at: typeof own.created_at === 'string' ? own.created_at : null,
            headSha,
          }
        }
        const response = await client.postPullComment(parsed.owner, parsed.name, number, '/lgtm')
        if (response.ok) {
          const data = response.data !== null && typeof response.data === 'object' ? response.data : {}
          const rawId = data.id ?? data.note_id ?? null
          return { number, status: 'posted', commentId: rawId === null ? null : String(rawId), at: new Date().toISOString(), headSha }
        }
        let message = `GitCode 返回 HTTP ${response.status}`
        try {
          message = client.failureOf(response.status, response.data, response.text, response.headers).message
        } catch {
          // Keep the generic HTTP message.
        }
        return { number, status: 'error', message, code: `http-${response.status}` }
      } catch (error) {
        return {
          number,
          status: 'error',
          message: errorMessage(error),
          code: error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'error',
        }
      }
    })
    const touched = results.filter((item) => item.status === 'posted' || item.status === 'already')
    if (touched.length > 0) {
      const now = new Date().toISOString()
      await store.mutate((current) => {
        if (current.approvals === null || typeof current.approvals !== 'object' || Array.isArray(current.approvals)) current.approvals = {}
        for (const item of touched) {
          current.approvals[repoKey(repo, item.number)] = {
            at: item.at || now,
            commentId: item.commentId ?? null,
            headSha: item.headSha || '',
            status: item.status,
          }
        }
      })
    }
    sendJson(res, 200, { ok: true, repo, results })
  })

  route(`${PREFIX}/token`, ['POST'], 'gitcode-pr-review: save token', async (req, res) => {
    const body = await readJsonBody(req)
    const credentials = credentialsService()
    if (credentials === null || typeof credentials.set !== 'function' || typeof credentials.unset !== 'function') {
      throw new HttpError(400, 'no-credential-store', '当前 DSH 没有可用的凭据存储，请在 shell 配置中导出 GITCODE_TOKEN。')
    }
    let described = null
    try {
      described = await credentials.describe(settings.tokenEnv)
    } catch {
      described = null
    }
    if (described !== null && described.writable !== true) {
      throw new HttpError(400, 'not-writable', `凭据 ${settings.tokenEnv} 当前不可写（来源：${described.source || '未知'}），请在对应的配置里修改。`)
    }
    try {
      if (body.clear === true) {
        await credentials.unset(settings.tokenEnv)
      } else {
        const token = typeof body.token === 'string' ? body.token.trim() : ''
        if (token === '') throw new HttpError(400, 'bad-token', '令牌不能为空')
        if (token.length > 4096) throw new HttpError(400, 'bad-token', '令牌过长')
        await credentials.set(settings.tokenEnv, token)
      }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, 'token-rejected', `保存令牌失败：${errorMessage(error)}`)
    }
    tokenProvider.forget()
    sendJson(res, 200, { ok: true, token: await describeToken({ force: true }) })
  })

  /** The same provider-grouped catalog the composer's model seat shows. */
  async function readModelCatalog() {
    const providers = ctx.llm.listProviders()
    const loaded = await Promise.all(providers.map(async (provider, order) => {
      try {
        const models = await ctx.llm.listModels(provider.id)
        const entries = []
        for (const model of models) {
          let reasoning = null
          try {
            const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
            if (resolved?.reasoning !== undefined) {
              reasoning = {
                efforts: (Array.isArray(resolved.reasoning.efforts) ? resolved.reasoning.efforts : [])
                  .filter((effort) => typeof effort?.id === 'string')
                  .map((effort) => ({
                    id: effort.id,
                    name: typeof effort.name === 'string' ? effort.name : effort.id,
                    ...(typeof effort.description === 'string' ? { description: effort.description } : {}),
                  })),
                ...(typeof resolved.reasoning.defaultEffort === 'string'
                  ? { defaultEffort: resolved.reasoning.defaultEffort }
                  : {}),
              }
            }
          } catch {
            reasoning = null
          }
          entries.push({
            id: model.id,
            name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
            ...(typeof model.description === 'string' ? { description: model.description } : {}),
            ...(reasoning === null ? {} : { reasoning }),
            ...(model.badge === undefined ? {} : { badge: model.badge }),
          })
        }
        return entries.length === 0
          ? { order, group: null, failure: null }
          : { order, group: { id: provider.id, name: provider.name || provider.id, models: entries }, failure: null }
      } catch (error) {
        return {
          order,
          group: null,
          failure: { id: provider.id, name: provider.name || provider.id, message: errorMessage(error) },
        }
      }
    }))
    return {
      groups: loaded.filter((item) => item.group !== null).sort((left, right) => left.order - right.order).map((item) => item.group),
      failures: loaded.filter((item) => item.failure !== null).map((item) => item.failure),
    }
  }

  route(`${PREFIX}/models`, ['GET'], 'gitcode-pr-review: model catalog', async (req, res) => {
    await preferenceReady
    const { groups, failures } = await readModelCatalog()
    let fallback = null
    try {
      fallback = resolveSelection(ctx, settings)
    } catch {
      fallback = null
    }
    sendJson(res, 200, {
      ok: true,
      groups,
      failures,
      default: fallback === null ? null : {
        provider: fallback.provider,
        model: fallback.model,
        reasoningEffort: fallback.reasoningEffort || null,
      },
      preference: modelPreference,
    })
  })

  route(`${PREFIX}/model`, ['POST'], 'gitcode-pr-review: choose model', async (req, res) => {
    await preferenceReady
    const body = await readJsonBody(req)
    let next = null
    if (body.followDefault === true) {
      next = { followDefault: true }
    } else {
      const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      const reasoningEffort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() : ''
      if (provider === '' || model === '' || provider.length > 200 || model.length > 200 || reasoningEffort.length > 100) {
        throw new HttpError(400, 'bad-model', 'provider 和 model 不能为空')
      }
      next = { provider, model, ...(reasoningEffort === '' ? {} : { reasoningEffort }) }
    }
    await store.mutate((current) => {
      const preferences = current.preferences !== null && typeof current.preferences === 'object' && !Array.isArray(current.preferences)
        ? current.preferences
        : {}
      preferences.model = next
      current.preferences = preferences
    })
    modelPreference = next
    sendJson(res, 200, { ok: true, preference: next })
  })

  /**
   * Raw pull requests of one state for one date window. The date bounds are
   * sent to GitCode so a narrow window fetches fewer pages, and the result is
   * cached briefly so switching repositories or changing search/sort does not
   * read GitCode again. A manual refresh passes `force`.
   */
  async function readPullList(repo, parsed, client, prState, query, force) {
    const key = `${repo}|${prState}|${query.field}|${query.from}|${query.to}`
    const cached = pullListCache.get(key)
    if (force !== true && cached !== undefined && Date.now() - cached.at < PR_LIST_TTL_MS) return cached.pulls
    if (force !== true && pullListInFlight.has(key)) return pullListInFlight.get(key)
    const bounds = listDateBounds(query)
    const options = { state: prState }
    if (prState === 'merged') options.maxPages = MERGED_LIST_PAGES
    if (bounds.after !== null) {
      if (bounds.field === 'created') options.createdAfter = bounds.after
      else options.updatedAfter = bounds.after
    }
    if (bounds.before !== null) {
      if (bounds.field === 'created') options.createdBefore = bounds.before
      else options.updatedBefore = bounds.before
    }
    const run = (async () => {
      let pulls = []
      try {
        pulls = await client.listPulls(parsed.owner, parsed.name, undefined, options)
      } catch (error) {
        // A merged list that cannot be read must not hide the open pull requests.
        if (prState !== 'merged') throw error
      }
      pullListCache.set(key, { at: Date.now(), pulls })
      return pulls
    })()
    if (force !== true) {
      pullListInFlight.set(key, run)
      const clear = () => {
        if (pullListInFlight.get(key) === run) pullListInFlight.delete(key)
      }
      run.then(clear, clear)
    }
    return run
  }

  /** repo#number → { at } for pull requests manually marked as read. */
  function readMarksOf(state) {
    const marks = state?.preferences?.read
    return marks !== null && typeof marks === 'object' && !Array.isArray(marks) ? marks : {}
  }

  async function readPrRows(repo, parsed, client, state, queryInput, options = {}) {
    const query = normalizeListQuery(queryInput || {})
    const force = options.force === true
    const [prs, mergedPulls] = await Promise.all([
      readPullList(repo, parsed, client, 'open', query, force),
      readPullList(repo, parsed, client, 'merged', query, force),
    ])
    const byNumber = new Map()
    for (const pull of prs) byNumber.set(Number(pull.number), pull)
    for (const pull of mergedPulls) {
      if (!byNumber.has(Number(pull.number))) byNumber.set(Number(pull.number), pull)
    }
    // Reviewed pull requests that left both lists (closed, or merged before
    // the merged list's reach) stay visible with their current state.
    const listed = new Set(byNumber.keys())
    const trackedNumbers = Object.values(state.reviews)
      .filter((record) => record !== null && typeof record === 'object' && record.repo === repo)
      .map((record) => Number(record.number))
      .filter((number) => Number.isInteger(number) && number > 0 && !listed.has(number))
      .slice(0, TRACKED_PR_LIMIT)
    const trackedPulls = await mapLimit(trackedNumbers, 4, async (number) => {
      const cached = pullStateCache.get(repoKey(repo, number))
      if (force !== true && cached !== undefined && Date.now() - cached.at < PR_LIST_TTL_MS) return cached.pull
      try {
        const pull = await client.getPull(parsed.owner, parsed.name, number)
        pullStateCache.set(repoKey(repo, number), { at: Date.now(), pull })
        return pull
      } catch {
        return null
      }
    })
    for (const pull of trackedPulls) {
      if (pull !== null && pull !== undefined && !byNumber.has(Number(pull.number))) byNumber.set(Number(pull.number), pull)
    }
    const allPulls = [...byNumber.values()]
    const readMarks = readMarksOf(state)
    return allPulls.map((pull) => {
      const number = Number(pull.number)
      const headSha = typeof pull?.head?.sha === 'string' ? pull.head.sha : ''
      const record = state.reviews[repoKey(repo, number)]
      const allRecordFindings = record !== undefined && Array.isArray(record.findings) ? record.findings : []
      const activeFindings = allRecordFindings.filter((item) => item !== null && typeof item === 'object' && item.status !== 'rejected')
      const review = record === undefined ? null : {
        headSha: record.headSha,
        reviewedAt: record.reviewedAt,
        findingsCount: activeFindings.length,
        rejectedCount: allRecordFindings.length - activeFindings.length,
        publishedCount: activeFindings.filter((item) => item.status === 'published').length,
        highCount: activeFindings.filter((item) => item.severity === 'P0' || item.severity === 'P1').length,
        summary: record.summary || '',
        stale: record.headSha !== headSha,
      }
      // A state check recorded on the review wins over the list's own state.
      const prState = typeof record?.prState === 'string' && record.prState !== 'open' ? record.prState : (pull.state || '')
      const mark = readMarks[repoKey(repo, number)]
      const approval = state.approvals !== null && typeof state.approvals === 'object' ? state.approvals[repoKey(repo, number)] : undefined
      return {
        read: mark !== undefined && mark !== null,
        readAt: typeof mark?.at === 'string' ? mark.at : null,
        number,
        title: typeof pull.title === 'string' ? pull.title : (record?.title || ''),
        author: pull?.user?.login || pull?.user?.name || (record?.author || ''),
        state: prState,
        draft: pull.draft === true,
        createdAt: pull.created_at || null,
        updatedAt: pull.updated_at || null,
        webUrl: `https://gitcode.com/${repo}/pull/${number}`,
        headSha,
        baseRef: pull?.base?.ref || '',
        headRef: pull?.head?.ref || '',
        additions: Number(pull.added_lines) || Number(record?.additions) || 0,
        deletions: Number(pull.removed_lines) || Number(record?.deletions) || 0,
        lgtm: approval !== null && typeof approval === 'object'
          ? {
            at: typeof approval.at === 'string' ? approval.at : null,
            commentId: approval.commentId ?? null,
            headSha: typeof approval.headSha === 'string' ? approval.headSha : '',
            status: typeof approval.status === 'string' ? approval.status : null,
          }
          : null,
        review,
      }
    })
  }

  /**
   * After answering one repository, warm the other configured repositories for
   * the same window in the background. Switching repositories then reads the
   * cache instead of waiting for GitCode. Failures are ignored here; the switch
   * itself reports a real error if it is still broken.
   */
  function prefetchOtherRepos(currentRepo, query) {
    if (settings.repos.length <= 1) return
    for (const repo of settings.repos) {
      if (repo === currentRepo) continue
      const parsed = parseRepo(repo)
      if (parsed === null) continue
      const key = `${repo}|${query.field}|${query.from}|${query.to}`
      if (prefetching.has(key)) continue
      prefetching.add(key)
      ;(async () => {
        try {
          const client = await clientFor()
          const state = await store.read()
          await readPrRows(repo, parsed, client, state, query, {})
        } catch {
          // Warm-up only.
        } finally {
          prefetching.delete(key)
        }
      })()
    }
  }

  route(`${PREFIX}/prs`, ['GET'], 'gitcode-pr-review: PR list', async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const repo = url.searchParams.get('repo') || settings.repos[0]
    const parsed = assertConfiguredRepo(repo)
    const query = normalizeListQuery({
      q: url.searchParams.get('q') ?? '',
      sort: url.searchParams.get('sort') ?? 'number-desc',
      field: url.searchParams.get('field') ?? 'created',
      from: url.searchParams.get('from') ?? '',
      to: url.searchParams.get('to') ?? '',
    })
    const force = url.searchParams.get('refresh') === '1'
    const client = await clientFor()
    const state = await store.read()
    const list = await readPrRows(repo, parsed, client, state, query, { force })
    const visible = applyListQuery(list, query)
    sendJson(res, 200, {
      ok: true,
      repo,
      prs: visible,
      total: list.length,
      query,
      jobs: jobsView(repo),
      fetchedAt: new Date().toISOString(),
    })
    prefetchOtherRepos(repo, query)
  })

  route(`${PREFIX}/read`, ['POST'], 'gitcode-pr-review: mark pull requests read', async (req, res) => {
    const body = await readJsonBody(req)
    const repo = typeof body.repo === 'string' ? body.repo : ''
    assertConfiguredRepo(repo)
    const read = body.read !== false
    const numbers = [...new Set((Array.isArray(body.numbers) ? body.numbers : [])
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0))]
    if (numbers.length === 0) throw new HttpError(400, 'bad-numbers', '至少选择一个 PR')
    if (numbers.length > 500) throw new HttpError(400, 'bad-numbers', '一次最多标记 500 个 PR')
    const at = new Date().toISOString()
    const marks = await store.mutate((current) => {
      if (current.preferences === null || typeof current.preferences !== 'object' || Array.isArray(current.preferences)) {
        current.preferences = {}
      }
      if (current.preferences.read === null || typeof current.preferences.read !== 'object' || Array.isArray(current.preferences.read)) {
        current.preferences.read = {}
      }
      for (const number of numbers) {
        const key = repoKey(repo, number)
        if (read) current.preferences.read[key] = { at, repo, number }
        else delete current.preferences.read[key]
      }
      return current.preferences.read
    })
    const readFor = Object.fromEntries(numbers.map((number) => [number, read && marks[repoKey(repo, number)] !== undefined]))
    sendJson(res, 200, { ok: true, repo, read, numbers, readFor, at })
  })

  route(`${PREFIX}/stats`, ['GET'], 'gitcode-pr-review: stats', async (req, res) => {
    const state = await store.read()
    const reviews = Object.values(state.reviews || {})
      .filter((record) => record !== null && typeof record === 'object')
      .sort((left, right) => String(right.reviewedAt || '').localeCompare(String(left.reviewedAt || '')))
    const activity = reviews.slice(0, 8).map((record) => {
      const findings = Array.isArray(record.findings) ? record.findings : []
      return {
        repo: record.repo,
        number: record.number,
        title: record.title || '',
        reviewedAt: record.reviewedAt || null,
        model: record.model || '',
        findings: findings.length,
        published: findings.filter((item) => item?.status === 'published').length,
        high: findings.filter((item) => item?.severity === 'P0' || item?.severity === 'P1').length,
        durationMs: record.durationMs || 0,
      }
    })
    sendJson(res, 200, {
      ok: true,
      stats: computeStats(state),
      activity,
      failures: (Array.isArray(state.failures) ? state.failures : []).slice(-10),
    })
  })

  route(`${PREFIX}/review`, ['GET', 'POST'], 'gitcode-pr-review: review', async (req, res) => {
    if (req.method === 'GET') {
      const url = new URL(req.url, 'http://localhost')
      const repo = url.searchParams.get('repo') || ''
      const number = Number(url.searchParams.get('number'))
      assertConfiguredRepo(repo)
      if (!Number.isInteger(number) || number <= 0) throw new HttpError(400, 'bad-number', 'PR 编号无效')
      const state = await store.read()
      const key = repoKey(repo, number)
      const record = state.reviews[key]
      if (record === undefined) throw new HttpError(404, 'no-review', '该 PR 还没有检视结果')
      sendJson(res, 200, { ok: true, record, job: jobs.get(key) || null })
      return
    }
    const body = await readJsonBody(req)
    const repo = typeof body.repo === 'string' ? body.repo : ''
    const numbers = normalizeNumbers(body.numbers)
    const { started, skipped } = await startReviews(repo, numbers, body.force === true)
    sendJson(res, 200, { ok: true, repo, started, skipped, jobs: jobsView(repo) })
  })

  route(`${PREFIX}/question`, ['POST'], 'gitcode-pr-review: question', async (req, res) => {
    const body = await readJsonBody(req)
    const repo = typeof body.repo === 'string' ? body.repo : ''
    const parsed = assertConfiguredRepo(repo)
    const number = Number(body.number)
    if (!Number.isInteger(number) || number <= 0) throw new HttpError(400, 'bad-number', 'PR 编号无效')
    const findingId = typeof body.findingId === 'string' ? body.findingId : ''
    const question = typeof body.question === 'string' ? body.question.trim() : ''
    if (question === '') throw new HttpError(400, 'bad-question', '质疑内容不能为空')
    if (question.length > 4000) throw new HttpError(400, 'bad-question', '质疑内容过长（最多 4000 字符）')
    const key = repoKey(repo, number)
    const state = await store.read()
    const record = state.reviews[key]
    if (record === undefined) throw new HttpError(404, 'no-review', '该 PR 还没有检视结果')
    const finding = Array.isArray(record.findings)
      ? record.findings.find((item) => item.id === findingId)
      : null
    if (finding === null || finding === undefined) throw new HttpError(404, 'no-finding', '检视意见不存在')
    const questionKey = `${key}#${findingId}`
    if (questioning.has(questionKey)) {
      throw new HttpError(409, 'questioning', '这条意见正在追问，请等待当前回答结束')
    }
    questioning.add(questionKey)
    try {
      if (reviewActiveFor(key)) {
        throw new HttpError(409, 'review-running', '该 PR 正在检视或重新检视，请等检视完成后再追问。')
      }
      let contextText
      try {
        contextText = await store.readContext(record.contextFile)
      } catch {
        throw new HttpError(409, 'context-missing', '检视上下文文件已丢失，请重新检视该 PR')
      }
      const result = await askQuestion({
        ctx,
        settings: effectiveSettings(),
        record,
        finding,
        contextText,
        question,
        signal: undefined,
      })
      const answeredAt = new Date().toISOString()
      const updated = await updateFinding(key, findingId, (current) => {
        if (!Array.isArray(current.questions)) current.questions = []
        current.questions.push({
          id: randomUUID(),
          question,
          answer: result.answer,
          askedAt: answeredAt,
          answeredAt,
        })
      })
      sendJson(res, 200, { ok: true, finding: updated, repo, number })
    } finally {
      questioning.delete(questionKey)
    }
  })

  route(`${PREFIX}/reject`, ['POST'], 'gitcode-pr-review: reject finding', async (req, res) => {
    const body = await readJsonBody(req)
    const repo = typeof body.repo === 'string' ? body.repo : ''
    assertConfiguredRepo(repo)
    const number = Number(body.number)
    if (!Number.isInteger(number) || number <= 0) throw new HttpError(400, 'bad-number', 'PR 编号无效')
    const findingId = typeof body.findingId === 'string' ? body.findingId : ''
    const rejected = body.rejected !== false
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 1000) : ''
    const key = repoKey(repo, number)
    if (reviewActiveFor(key)) {
      throw new HttpError(409, 'review-running', '该 PR 正在检视或重新检视，请等检视完成后再处理。')
    }
    let updated = null
    await store.mutate((current) => {
      const record = current.reviews[key]
      if (record === undefined) throw new HttpError(404, 'no-review', '该 PR 还没有检视结果')
      const finding = Array.isArray(record.findings)
        ? record.findings.find((item) => item !== null && typeof item === 'object' && item.id === findingId)
        : null
      if (finding === null || finding === undefined) throw new HttpError(404, 'no-finding', '检视意见不存在')
      if (!Array.isArray(current.lessons)) current.lessons = []
      const lessonKey = (item) => item !== null && typeof item === 'object' &&
        item.repo === repo && item.number === number && item.findingId === finding.id
      if (rejected) {
        if (finding.status !== 'draft' && finding.status !== 'rejected') {
          const message = finding.status === 'published'
            ? '已提交的意见不能驳回'
            : '这条意见正在提交或提交结果未知，暂时不能驳回'
          throw new HttpError(409, 'not-rejectable', message)
        }
        const rejectedAt = new Date().toISOString()
        finding.status = 'rejected'
        finding.rejectedAt = rejectedAt
        finding.rejectionReason = reason
        const lesson = {
          id: randomUUID(),
          repo,
          number,
          findingId: finding.id,
          category: finding.category || '',
          severity: finding.severity || '',
          title: finding.title || '',
          path: finding.path || '',
          line: finding.line || 0,
          description: String(finding.description || '').slice(0, 1200),
          suggestion: String(finding.suggestion || '').slice(0, 600),
          reason,
          questions: (Array.isArray(finding.questions) ? finding.questions : [])
            .filter((item) => item !== null && typeof item === 'object')
            .slice(-4)
            .map((item) => ({
              question: String(item.question || '').slice(0, 1500),
              answer: String(item.answer || '').slice(0, 1500),
            })),
          rejectedAt,
          model: record.model || '',
          headSha: record.headSha || '',
        }
        current.lessons = current.lessons.filter((item) => !lessonKey(item))
        current.lessons.push(lesson)
        if (current.lessons.length > 100) current.lessons = current.lessons.slice(-100)
      } else {
        if (finding.status !== 'rejected') throw new HttpError(409, 'not-rejected', '这条意见还没有被驳回')
        finding.status = 'draft'
        finding.rejectedAt = null
        finding.rejectionReason = null
        current.lessons = current.lessons.filter((item) => !lessonKey(item))
      }
      updated = finding
    })
    sendJson(res, 200, { ok: true, rejected, finding: updated, repo, number })
  })

  route(`${PREFIX}/publish`, ['POST'], 'gitcode-pr-review: publish inline comment', async (req, res) => {
    const body = await readJsonBody(req)
    const repo = typeof body.repo === 'string' ? body.repo : ''
    const parsed = assertConfiguredRepo(repo)
    const number = Number(body.number)
    if (!Number.isInteger(number) || number <= 0) throw new HttpError(400, 'bad-number', 'PR 编号无效')
    const findingId = typeof body.findingId === 'string' ? body.findingId : ''
    const force = body.force === true
    const key = repoKey(repo, number)
    const publishKey = `${key}#${findingId}`
    if (publishing.has(publishKey)) {
      throw new HttpError(409, 'publishing', '这条意见正在提交，请等待当前提交结束')
    }
    publishing.add(publishKey)
    try {
      const state = await store.read()
      const record = state.reviews[key]
      if (record === undefined) throw new HttpError(404, 'no-review', '该 PR 还没有检视结果')
      const finding = Array.isArray(record.findings)
        ? record.findings.find((item) => item.id === findingId)
        : null
      if (finding === null || finding === undefined) throw new HttpError(404, 'no-finding', '检视意见不存在')
      if (reviewActiveFor(key)) {
        throw new HttpError(409, 'review-running', '该 PR 正在检视或重新检视，请等检视完成后再提交。')
      }
      if (finding.status === 'rejected') {
        throw new HttpError(409, 'rejected', '这条意见已被驳回，恢复后才能提交')
      }
      if (finding.status === 'published') {
        throw new HttpError(409, 'already-published', '这条意见已经提交过了')
      }
      const client = await clientFor()
      // Every finding checks the pull request state first: a merged or closed
      // pull request takes no review comments, and the state is remembered.
      const pull = await client.getPull(parsed.owner, parsed.name, number)
      if (pull?.state !== 'open') {
        const prState = pull?.state === 'merged' ? 'merged' : 'closed'
        await markPrState(key, prState)
        throw new HttpError(
          409,
          prState === 'merged' ? 'pr-merged' : 'pr-closed',
          prState === 'merged' ? 'PR 已合入，不能再提交检视意见。' : 'PR 已关闭，不能再提交检视意见。',
          { prState },
        )
      }
      if (pull?.head?.sha !== record.headSha) {
        throw new HttpError(409, 'stale', 'PR 的 head 已更新，当前意见基于旧提交；请重新检视后再提交')
      }
      const bodyText = normalizeBody(typeof body.body === 'string' && body.body.trim() !== ''
        ? body.body
        : toCommentBody(finding))
      const errors = validateComment(bodyText, finding.path, finding.line)
      if (errors.length > 0) {
        throw new HttpError(400, 'invalid-body', '提交正文未通过格式自检', { errors })
      }
      if ((finding.status === 'unknown' || finding.status === 'posting') &&
          finding.lastAttemptAt &&
          Date.now() - Date.parse(finding.lastAttemptAt) < PUBLISH_UNCERTAIN_COOLDOWN_MS) {
        throw new HttpError(409, 'unknown', '上次提交结果未知，请等待 15 秒后再试；也可以到 PR 页面确认是否已经出现该评论')
      }
      const existingRead = await readExistingDiffComments(client, parsed.owner, parsed.name, number, { limit: 200 })
      const headerExact = existingRead.headers.find((item) => normalizeBody(item.body) === bodyText)
      if (headerExact !== undefined) {
        const updated = await markPublished(key, findingId, {
          id: headerExact.id,
          discussionId: headerExact.discussion_id || null,
        }, bodyText)
        sendJson(res, 200, {
          ok: true,
          recovered: true,
          finding: updated,
          noteId: updated.noteId,
          discussionId: updated.discussionId,
        })
        return
      }
      const matches = findDuplicateMatches(existingRead.all, {
        body: bodyText,
        path: finding.path,
        position: finding.line,
      })
      const exact = matches.find((item) => item.reason === 'exact-body')
      if (exact !== undefined) {
        const note = existingRead.all.find((item) => item.id === exact.id) || null
        const updated = await markPublished(key, findingId, note, bodyText)
        sendJson(res, 200, {
          ok: true,
          recovered: true,
          finding: updated,
          noteId: updated.noteId,
          discussionId: updated.discussionId,
        })
        return
      }
      const sameAnchor = matches.filter((item) => item.reason === 'same-anchor')
      if (sameAnchor.length > 0 && !force) {
        throw new HttpError(409, 'duplicate', '同一文件同一行已经有行内检视意见，确认不是重复后再提交', {
          matches: sameAnchor,
        })
      }
      const previousStatus = finding.status
      await updateFinding(key, findingId, (current) => {
        current.status = 'posting'
        current.lastAttemptAt = new Date().toISOString()
        current.lastError = null
        current.attemptBody = bodyText
      })
      let result
      try {
        result = await client.postInlineComment(parsed.owner, parsed.name, number, {
          body: bodyText,
          path: finding.path,
          position: finding.line,
        })
      } catch (error) {
        if (error?.code === 'aborted') throw new HttpError(499, 'aborted', '提交已取消')
        if (error?.code === 'timeout' || error?.code === 'network') {
          await markUnknown(key, findingId, errorMessage(error))
          throw new HttpError(502, 'unknown', '提交结果未知：请求可能已到达 GitCode。请先到 PR 页面确认是否已有该评论，稍后再刷新重试。')
        }
        throw error
      }
      if (!result.ok && result.status < 500) {
        await updateFinding(key, findingId, (current) => {
          current.status = previousStatus
          current.lastError = result.text ? result.text.slice(0, 500) : `GitCode HTTP ${result.status}`
        })
        throw new HttpError(400, 'publish-failed', `GitCode 拒绝了这条评论${result.status ? `（HTTP ${result.status}）` : ''}`)
      }
      if (!result.ok && result.status >= 500) {
        await markUnknown(key, findingId, `GitCode HTTP ${result.status}`)
        throw new HttpError(502, 'unknown', '提交结果未知：GitCode 返回服务端错误。请先到 PR 页面确认，再决定是否重试。')
      }
      let found = null
      for (let attempt = 0; attempt < 3 && found === null; attempt += 1) {
        if (attempt > 0) await delay(700 * attempt)
        try {
          found = await findPostedInlineComment(
            client,
            parsed.owner,
            parsed.name,
            number,
            bodyText,
            finding.line,
          )
        } catch (error) {
          await markUnknown(key, findingId, errorMessage(error))
          throw new HttpError(502, 'unknown', '提交结果未知：已发送请求，但核对评论列表时失败。请先到 PR 页面确认。')
        }
      }
      if (found === null) {
        await markUnknown(key, findingId, 'HTTP 成功但评论列表未找到对应记录')
        throw new HttpError(502, 'unknown', '已收到 GitCode 成功响应，但暂未在评论列表中找到该评论。请刷新 PR 页面确认，稍后再试。')
      }
      let updated = await markPublished(key, findingId, {
        id: found.id,
        discussionId: found.discussion_id || null,
      }, bodyText)
      safeLog('info', 'published inline comment for %s PR #%d finding %s as note %s', repo, number, findingId, String(updated.noteId))
      // The pull request may have been merged while the comment was going out.
      // Check again, and if it was, take the comment back.
      let withdrawn = null
      let prState = 'open'
      try {
        const after = await client.getPull(parsed.owner, parsed.name, number)
        prState = after?.state === 'merged' ? 'merged' : after?.state === 'open' ? 'open' : 'closed'
      } catch {
        prState = 'open'
      }
      if (prState !== 'open') {
        await markPrState(key, prState)
        if (prState === 'merged') {
          let deleted = false
          let deleteStatus = null
          try {
            const removal = await client.deleteComment(parsed.owner, parsed.name, found.id)
            deleted = removal.ok
            deleteStatus = removal.status
          } catch {
            deleted = false
          }
          withdrawn = deleted ? 'deleted' : 'failed'
          updated = await updateFinding(key, findingId, (current) => {
            current.withdrawn = withdrawn
            current.withdrawnAt = new Date().toISOString()
            current.withdrawStatus = deleteStatus
          })
          safeLog('warn', 'PR %s #%d was merged right after publishing note %s; withdrawal %s (HTTP %s)', repo, number, String(found.id), withdrawn, String(deleteStatus))
        }
      }
      sendJson(res, 200, {
        ok: true,
        recovered: false,
        finding: updated,
        noteId: updated.noteId,
        discussionId: updated.discussionId,
        prState,
        withdrawn,
      })
    } finally {
      publishing.delete(publishKey)
    }
  })

  /* --------------------------------------------------------------- agent tool */

  // The page and the agent share one operation set. Publishing stays a user
  // action: the tool can read, start a local review and read its result.
  const agentToolDisposers = new Map()

  const toolText = (lines) => lines.filter((line) => typeof line === 'string' && line.trim() !== '').join('\n')

  function capabilityText(capability) {
    if (capability === null || capability === undefined) return '未记录（旧版内置规则）'
    if (capability.source === 'skill') {
      return `Skill「${capability.name}」${capability.fallbackReason ? `（${capability.fallbackReason}）` : ''}`
    }
    if (capability.source === 'builtin') return '内置规则（旧版）'
    if (capability.fallbackReason) return `未选择 Skill（${capability.fallbackReason}）`
    return '未选择 Skill'
  }

  function reviewStatusText(record, headSha) {
    if (record === undefined) return '未检视'
    const findings = Array.isArray(record.findings) ? record.findings : []
    const active = findings.filter((item) => item !== null && typeof item === 'object' && item.status !== 'rejected')
    const published = active.filter((item) => item.status === 'published').length
    const rejected = findings.length - active.length
    const stale = typeof headSha === 'string' && headSha !== '' && record.headSha !== headSha
    return `已检视 ${active.length} 条意见（已提交 ${published}${rejected > 0 ? `，已驳回 ${rejected}` : ''}）${stale ? '，PR 有新提交，结果已过期' : ''}`
  }

  async function toolList(repo) {
    const parsed = assertConfiguredRepo(repo)
    const client = await clientFor()
    const state = await store.read()
    const rows = await readPrRows(repo, parsed, client, state)
    const stateText = (value) => (value === 'merged' ? '已合入' : value === 'closed' ? '已关闭' : '未合入')
    const lines = [`${repo}：${rows.length} 个 PR（未合入的在前；已检视且已合入/已关闭的也会列出）`]
    const shown = rows.slice(0, 120)
    for (const row of shown) {
      const record = state.reviews[repoKey(repo, row.number)]
      const title = String(row.title || '').replace(/\s+/g, ' ').slice(0, 80)
      lines.push(`#${row.number} | ${stateText(row.state)}${row.read ? ' | 已读' : ''} | ${title} | ${row.author || '未知'} | 创建 ${row.createdAt || ''} | +${row.additions}/-${row.deletions} | ${reviewStatusText(record, row.headSha)}`)
    }
    if (rows.length > shown.length) lines.push(`其余 ${rows.length - shown.length} 个未列出`)
    return toolText(lines)
  }

  async function toolConfig() {
    await preferenceReady
    const token = await describeToken()
    let selection = null
    try {
      selection = resolveSelection(ctx, effectiveSettings())
    } catch {
      selection = null
    }
    const capability = await inspectReviewCapability({ settings: effectiveSettings() })
    const library = await listLibrarySkills(settings)
    return toolText([
      '插件配置',
      `仓库（${settings.repos.length}）：${settings.repos.join('、')}`,
      `页面可保存配置：${configEditor() !== null ? '是' : '否'}`,
      `令牌（${settings.tokenEnv}）：${token.present ? `已配置，来源 ${token.source}` : '未配置'}；${token.managed ? `凭据存储${token.writable ? '可写' : '不可写'}` : '当前 DSH 没有凭据存储'}`,
      `模型：${selection === null ? '（无）' : `${selection.provider}/${selection.model}（${selection.source}）`}`,
      `检视 Skill：${capabilityText(capability)}；Skill 库 ${library.items.length} 个（${library.root}）`,
      `文件夹选择器：${directoryPickerKind() === 'native' ? '原生文件夹选择' : directoryPickerKind() === 'browse' ? '浏览器内目录浏览（当前页面未实现该选择器 UI）' : '不可用'}`,
      `项目上下文本地 clone 根目录：${settings.localRepoRoots.length > 0 ? settings.localRepoRoots.join('、') : '（未配置）'}`,
      `数据目录：${settings.stateDir}`,
      '在「PR 检视」页面右上角「设置」里管理 Skill 库与仓库；页面顶部「规则」选择下一次检视使用的 Skill。这个工具不会修改配置。',
    ])
  }

  async function toolSkills(inspectName) {
    const library = await listLibrarySkills(settings)
    const capability = await inspectReviewCapability({ settings: effectiveSettings() })
    const lines = ['检视 Skill 库（插件数据目录）', `目录：${library.root}`]
    if (library.error) {
      lines.push(`读取 Skill 库失败：${library.error}`)
    } else if (library.items.length === 0) {
      lines.push('（还没有导入 Skill：在「PR 检视」→「设置」里通过文件夹选择添加）')
    }
    for (const item of library.items) {
      const summary = item.description ? `：${String(item.description).replace(/\s+/g, ' ').slice(0, 100)}` : ''
      lines.push(`- ${item.name}${summary}`)
    }
    lines.push(`当前选择（页面）：${skillPreference || '（未在页面选择）'}；配置默认：${settings.reviewSkill || '（空）'}`)
    lines.push(`当前生效：${capabilityText(capability)}`)
    if (typeof inspectName === 'string' && inspectName.trim() !== '') {
      const name = inspectName.trim()
      if (!library.items.some((item) => item.name === name)) {
        lines.push(`检查「${name}」：不在 Skill 库中`)
      } else {
        const checked = await inspectReviewCapability({ settings: { ...effectiveSettings(), reviewSkill: name, reviewSkillPreference: name } })
        if (checked.source === 'skill') {
          lines.push(`检查「${name}」：可加载，参考文件 ${checked.references.length} 个${checked.references.length > 0 ? `（${checked.references.join('、')}）` : ''}`)
        } else {
          lines.push(`检查「${name}」：不可用（${checked.fallbackReason || '未找到'}）`)
        }
      }
    }
    lines.push('在「PR 检视」页面顶部「规则」选择下一次检视使用的 Skill；在右上角「设置」里通过文件夹选择导入或移除 Skill。这个工具不会修改配置。')
    return toolText(lines)
  }

  async function toolGet(repo, number) {
    const key = repoKey(repo, number)
    const state = await store.read()
    const record = state.reviews[key]
    const job = jobs.get(key)
    const lines = [`${repo} PR #${number}`]
    if (job !== undefined) {
      lines.push(`任务：${job.status}${job.stage ? `（${job.stage}）` : ''}${job.message ? ` ${job.message}` : ''}`)
    }
    if (record === undefined) {
      lines.push('还没有检视结果。')
      return toolText(lines)
    }
    lines.push(
      `标题：${record.title || ''}`,
      `链接：${record.webUrl}`,
      `PR 状态：${record.prState === 'merged' ? '已合入' : record.prState === 'closed' ? '已关闭' : '未合入（以提交时的检查为准）'}`,
      `检视 head：${record.headSha}`,
      `检视时间：${record.reviewedAt}`,
      `模型：${record.model || '未知'}`,
      `检视规则：${capabilityText(record.capability)}`,
      `变更规模：${record.files || 0} 文件，+${record.additions || 0}/-${record.deletions || 0}`,
      Array.isArray(record.batches) && record.batches.length > 1
        ? `分批检视：${record.batches.length} 批（${record.batches.filter((item) => item.failed === true).length} 批失败）`
        : '分批检视：单次',
      `结论：${record.summary || '（无）'}`,
    )
    const findings = Array.isArray(record.findings) ? record.findings : []
    if (findings.length === 0) lines.push('候选意见：无')
    for (const [index, finding] of findings.entries()) {
      const questions = Array.isArray(finding.questions) ? finding.questions.length : 0
      const statusText = finding.status === 'rejected' ? '已驳回' : finding.status === 'published' ? '已提交' : finding.status === 'draft' ? '草稿' : finding.status
      lines.push(`${index + 1}. [${finding.severity}] 【${finding.category}】${finding.title} — ${finding.path}:${finding.line}（${statusText}${questions > 0 ? `，质疑 ${questions} 次` : ''}）`)
    }
    lines.push('提交行内检视意见只能在「PR 检视」页面由用户确认后进行。')
    return toolText(lines)
  }

  async function toolModels() {
    await preferenceReady
    const { groups, failures } = await readModelCatalog()
    let fallback = null
    try {
      fallback = resolveSelection(ctx, settings)
    } catch {
      fallback = null
    }
    const lines = ['可用模型（按提供方分组，与对话框的模型选择一致）']
    for (const group of groups) {
      const models = group.models.map((model) => {
        const efforts = model.reasoning?.efforts?.map((effort) => effort.id).join('/')
        return `${model.name} [${model.id}]${efforts ? `（推理强度 ${efforts}）` : ''}`
      }).join('；')
      lines.push(`- ${group.name}（${group.id}）：${models}`)
    }
    for (const failure of failures) lines.push(`- ${failure.name}：读取失败（${failure.message}）`)
    lines.push(`DSH 默认模型：${fallback === null ? '（无）' : `${fallback.provider}/${fallback.model}`}`)
    lines.push(`本插件当前选择：${modelPreference === null
      ? '未在页面选择（使用插件配置或 DSH 默认）'
      : modelPreference.followDefault === true
        ? '跟随 DSH 默认模型'
        : `${modelPreference.provider}/${modelPreference.model}${modelPreference.reasoningEffort ? `（推理强度 ${modelPreference.reasoningEffort}）` : ''}`}`)
    lines.push('在「PR 检视」页面右上角可以切换模型；这个工具不会修改选择。')
    return toolText(lines)
  }

  async function toolReview(repo, numbers, force, wait, waitSeconds, signal) {
    const { started, skipped } = await startReviews(repo, numbers, force)
    const lines = []
    if (skipped.length > 0) {
      lines.push(`未开始：${skipped.map((item) => `#${item.number}（${item.reason}）`).join('、')}`)
    }
    if (!wait || started.length === 0) {
      lines.push(`已开始检视：${started.map((number) => `#${number}`).join('、') || '无'}`)
      lines.push('用 action=get 查看进度和结果。')
      return toolText(lines)
    }
    const deadline = Date.now() + waitSeconds * 1000
    const pending = new Set(started)
    while (pending.size > 0 && Date.now() < deadline && !signal.aborted) {
      await delay(1000, signal).catch(() => {})
      for (const number of [...pending]) {
        const job = jobs.get(repoKey(repo, number))
        if (job === undefined || job.status === 'done' || job.status === 'error' || job.status === 'skipped') {
          pending.delete(number)
        }
      }
    }
    for (const number of started) {
      const job = jobs.get(repoKey(repo, number))
      if (job === undefined) {
        lines.push(`#${number}：任务已不存在`)
        continue
      }
      lines.push(`#${number}：${job.status}${job.stage ? `（${job.stage}）` : ''}${job.message ? ` ${job.message}` : ''}`)
    }
    if (pending.size > 0) {
      lines.push(`仍在进行：${[...pending].map((number) => `#${number}`).join('、')}；用 action=get 查看进度。`)
    } else {
      lines.push('用 action=get 查看某个 PR 的候选意见。提交行内检视意见只能在「PR 检视」页面由用户确认后进行。')
    }
    return toolText(lines)
  }

  const toolDefinition = {
    name: 'gitcode_pr_review',
    description: '读取 GitCode 仓库的打开 PR、发起只读检视并查看本地候选检视意见，也可以列出可用模型和检视 Skill。检视只生成本地草稿，不会向 GitCode 写入任何内容；提交行内检视意见必须由用户在「PR 检视」页面确认。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'review', 'get', 'models', 'skills', 'config'],
          description: 'list：列出 PR（含已检视且已合入/已关闭的）；review：发起检视；get：查看某个 PR 的检视结果；models：列出可用模型和当前选择；skills：列出可用检视 Skill 并检查其中一个；config：查看仓库、令牌、模型和检视规则的配置状态。',
        },
        skill: { type: 'string', description: 'skills 动作：检查这个 Skill 能否加载并列出其参考文件。' },
        repo: { type: 'string', description: 'owner/repo；省略时使用插件配置的第一个仓库。' },
        numbers: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          description: 'PR 编号。review 可传多个；get 只取第一个。',
        },
        force: { type: 'boolean', description: '该提交已有检视结果时是否重新检视。默认 false。' },
        wait: { type: 'boolean', description: 'review 时是否等待检视结束，默认 true。' },
        waitSeconds: { type: 'integer', minimum: 5, maximum: 900, description: '等待检视结束的最长秒数，默认 600。' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    timeoutMs: 960_000,
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      const repo = typeof input.repo === 'string' && input.repo.trim() !== '' ? input.repo.trim() : settings.repos[0]
      if (input.action === 'list') return toolList(repo)
      if (input.action === 'models') return toolModels()
      if (input.action === 'skills') return toolSkills(typeof input.skill === 'string' ? input.skill : '')
      if (input.action === 'config') return toolConfig()
      const numbers = Array.isArray(input.numbers) ? normalizeNumbers(input.numbers) : []
      if (input.action === 'get') {
        if (numbers.length === 0) throw new Error('get 需要提供 PR 编号（numbers）')
        return toolGet(repo, numbers[0])
      }
      if (input.action === 'review') {
        if (numbers.length === 0) throw new Error('review 需要提供至少一个 PR 编号（numbers）')
        const waitSeconds = Number.isInteger(input.waitSeconds) ? Math.min(900, Math.max(5, input.waitSeconds)) : 600
        return toolReview(repo, numbers, input.force === true, input.wait !== false, waitSeconds, exec.signal)
      }
      throw new Error('action 必须是 list、review、get、models、skills 或 config')
    },
  }

  function registerAgentTool(ownerCtx, key) {
    let toolsService
    try {
      toolsService = typeof ownerCtx.get === 'function' ? ownerCtx.get('tools') : undefined
    } catch {
      toolsService = undefined
    }
    if (toolsService === undefined || toolsService === null || typeof toolsService.register !== 'function') return
    try {
      const dispose = toolsService.register(toolDefinition)
      if (typeof dispose === 'function') agentToolDisposers.set(key, dispose)
    } catch (error) {
      safeLog('warn', 'could not register the agent tool: %s', errorMessage(error))
    }
  }

  let rootTools = false
  try {
    rootTools = typeof ctx.get === 'function' && ctx.get('tools') !== undefined
  } catch {
    rootTools = false
  }
  if (rootTools) {
    registerAgentTool(ctx, 'root')
  } else if (typeof ctx.on === 'function') {
    ctx.on('agent/created', (payload) => {
      const agent = payload?.agent
      if (agent === undefined || agent === null || agent.ctx === undefined) return undefined
      registerAgentTool(agent.ctx, agent)
      return undefined
    })
  }

  ctx.effect(() => () => {
    disposed = true
    for (const controller of controllers.values()) controller.abort()
    controllers.clear()
    queue.length = 0
    for (const dispose of agentToolDisposers.values()) {
      try {
        dispose()
      } catch {
        // Tool cleanup is best-effort while the plugin unloads.
      }
    }
    agentToolDisposers.clear()
  }, 'gitcode-pr-review: abort jobs on unload')

  safeLog('info', 'ready: %d repos, state at %s', settings.repos.length, settings.stateDir)
}
