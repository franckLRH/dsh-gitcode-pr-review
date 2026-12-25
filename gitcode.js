/**
 * Minimal GitCode v5 REST client used by the plugin.
 *
 * Reads use bounded pagination and retry 429/5xx responses. A write is sent
 * once and never retried here: an inline comment that may have been created
 * must be reconciled by reading the PR's comments first.
 */

export class GitCodeError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'GitCodeError'
    this.code = options.code || 'gitcode'
    this.status = options.status ?? null
    this.data = options.data ?? null
    this.retryAfterMs = options.retryAfterMs ?? null
  }
}

const DEFAULT_API_BASE = 'https://api.gitcode.com/api/v5'
const DEFAULT_TIMEOUT_MS = 30_000
const PER_PAGE = 100
const MAX_PAGES = 10

function encodeSegment(value) {
  return encodeURIComponent(String(value))
}

function repositoryPath(owner, repo) {
  return `/repos/${encodeSegment(owner)}/${encodeSegment(repo)}`
}

function contentPath(path) {
  return String(path || '').split('/').map(encodeSegment).join('/')
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GitCodeError('请求已取消', { code: 'aborted' }))
      return
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new GitCodeError('请求已取消', { code: 'aborted' }))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

function failureOf(status, data, text, headers) {
  const body = data && typeof data === 'object' ? data : null
  const message = (body && (body.error_message || body.message || body.error)) ||
    (typeof text === 'string' && text.trim() !== '' ? text.trim().slice(0, 400) : '') ||
    `GitCode 返回 HTTP ${status}`
  const code = status === 401 ? 'unauthenticated'
    : status === 403 ? 'forbidden'
      : status === 404 ? 'not-found'
        : status === 429 ? 'rate-limited'
          : status >= 500 ? 'server'
            : 'failed'
  const retryAfter = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null
  const seconds = retryAfter === null ? NaN : Number(retryAfter)
  return new GitCodeError(String(message), {
    code,
    status,
    data: body,
    retryAfterMs: Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : null,
  })
}

/**
 * @param {{ token: string, apiBase?: string, timeoutMs?: number }} options
 */
export function createGitCodeClient(options = {}) {
  const token = typeof options.token === 'string' ? options.token : ''
  const apiBase = (typeof options.apiBase === 'string' && options.apiBase !== '' ? options.apiBase : DEFAULT_API_BASE)
    .replace(/\/+$/, '')
  const defaultTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS

  async function request(method, apiPath, requestOptions = {}) {
    const query = requestOptions.query
    const search = query === undefined ? '' : `?${new URLSearchParams(query).toString()}`
    const url = `${apiBase}${apiPath}${search}`
    const headers = {
      Accept: 'application/json',
      'Private-Token': token,
      ...(requestOptions.headers || {}),
    }
    let body
    if (requestOptions.body !== undefined) {
      body = requestOptions.body
      headers['Content-Type'] = requestOptions.contentType || 'application/json'
    }
    const controller = new AbortController()
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, requestOptions.timeoutMs || defaultTimeoutMs)
    const onAbort = () => controller.abort()
    if (requestOptions.signal) {
      if (requestOptions.signal.aborted) controller.abort()
      else requestOptions.signal.addEventListener('abort', onAbort, { once: true })
    }
    const cleanup = () => {
      clearTimeout(timeout)
      if (requestOptions.signal) requestOptions.signal.removeEventListener('abort', onAbort)
    }
    let response
    let text = ''
    try {
      response = await fetch(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      })
      text = await response.text()
    } catch (error) {
      cleanup()
      if (requestOptions.signal?.aborted) throw new GitCodeError('请求已取消', { code: 'aborted' })
      if (timedOut) throw new GitCodeError('访问 GitCode 超时', { code: 'timeout' })
      throw new GitCodeError('无法访问 GitCode', { code: 'network' })
    } finally {
      cleanup()
    }
    let data = null
    if (text !== '') {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }
    return {
      ok: response.ok,
      status: response.status,
      data,
      text,
      headers: response.headers,
    }
  }

  function ensureOk(result, action) {
    if (result.ok) return result.data
    throw failureOf(result.status, result.data, result.text, result.headers)
  }

  async function getJson(apiPath, requestOptions = {}, attempts = 2) {
    let lastError = null
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const result = await request('GET', apiPath, requestOptions)
      if (result.ok) return result.data
      const failure = failureOf(result.status, result.data, result.text, result.headers)
      if (attempt + 1 >= attempts || (result.status !== 429 && result.status < 500)) throw failure
      lastError = failure
      await sleep(failure.retryAfterMs ?? 1200 * (attempt + 1), requestOptions.signal)
    }
    throw lastError
  }

  async function readPages(apiPath, requestOptions = {}) {
    const items = []
    const maxPages = Number.isInteger(requestOptions.maxPages) && requestOptions.maxPages > 0
      ? Math.min(requestOptions.maxPages, MAX_PAGES)
      : MAX_PAGES
    for (let page = 1; page <= maxPages; page += 1) {
      const data = await getJson(apiPath, {
        ...requestOptions,
        query: { per_page: PER_PAGE, page, ...(requestOptions.query || {}) },
      })
      const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : null
      if (list === null) throw new GitCodeError('GitCode 返回的分页数据格式异常', { code: 'unavailable' })
      items.push(...list)
      if (list.length < PER_PAGE) break
    }
    return items
  }

  return {
    /**
     * Pull requests of one repository in one state, most recently updated
     * first. `options.state` defaults to `open`; `options.maxPages` bounds how
     * many pages are read.
     */
    async listPulls(owner, repo, signal, options = {}) {
      const state = typeof options.state === 'string' && options.state !== '' ? options.state : 'open'
      const query = { state, sort: 'updated', direction: 'desc' }
      // GitCode filters the list itself, so a narrow date window also means
      // fewer pages to fetch. Unsupported ends are simply skipped by the API.
      if (typeof options.createdAfter === 'string' && options.createdAfter !== '') query.created_after = options.createdAfter
      if (typeof options.createdBefore === 'string' && options.createdBefore !== '') query.created_before = options.createdBefore
      if (typeof options.updatedAfter === 'string' && options.updatedAfter !== '') query.since = options.updatedAfter
      if (typeof options.updatedBefore === 'string' && options.updatedBefore !== '') query.updated_before = options.updatedBefore
      const list = await readPages(`${repositoryPath(owner, repo)}/pulls`, {
        signal,
        maxPages: options.maxPages,
        query,
      })
      return list.filter((item) => item && (item.state === state || (state === 'open' && item.state === undefined)))
    },

    async getPull(owner, repo, number, signal) {
      return getJson(`${repositoryPath(owner, repo)}/pulls/${Number(number)}`, { signal })
    },

    /** The account behind the current token, used to avoid duplicate /lgtm comments. */
    async getCurrentUser(signal) {
      return getJson('/user', { signal })
    },

    async listFiles(owner, repo, number, signal) {
      return readPages(`${repositoryPath(owner, repo)}/pulls/${Number(number)}/files`, { signal })
    },

    async listComments(owner, repo, number, signal) {
      return readPages(`${repositoryPath(owner, repo)}/pulls/${Number(number)}/comments`, { signal })
    },

    async getCommentDetail(owner, repo, commentId, signal) {
      return getJson(`${repositoryPath(owner, repo)}/pulls/comments/${encodeSegment(commentId)}`, { signal })
    },

    /**
     * Entries of one repository directory at a commit; [] when the path is a
     * file, missing or unreadable.
     */
    async listDirectory(owner, repo, dirPath, ref, signal) {
      const dir = String(dirPath || '').replace(/^\/+|\/+$/g, '')
      const suffix = dir === '' ? '' : `/${contentPath(dir)}`
      try {
        const data = await getJson(`${repositoryPath(owner, repo)}/contents${suffix}`, {
          signal,
          query: { ref },
        })
        if (!Array.isArray(data)) return []
        return data
          .filter((item) => item !== null && typeof item === 'object' && typeof item.path === 'string')
          .map((item) => ({
            path: item.path,
            type: item.type === 'dir' || item.type === 'tree' ? 'dir' : 'file',
          }))
      } catch {
        return []
      }
    },

    /**
     * Head text of one repository file at a commit. Returns null for a
     * directory, a non-file, a too-large file or an unavailable answer.
     */
    async getContents(owner, repo, filePath, ref, signal) {
      const data = await getJson(`${repositoryPath(owner, repo)}/contents/${contentPath(filePath)}`, {
        signal,
        query: { ref },
      })
      if (data === null || typeof data !== 'object' || Array.isArray(data) || data.type !== 'file') return null
      const size = Number(data.size)
      if (Number.isFinite(size) && size > 2 * 1024 * 1024) return null
      if (typeof data.content !== 'string') return null
      if (data.encoding === 'base64') {
        try {
          return Buffer.from(data.content, 'base64').toString('utf8')
        } catch {
          return null
        }
      }
      return data.content
    },

    /**
     * Delete one pull request comment by its numeric id. GitCode answers 405
     * for inline diff comments, so the result is returned as-is.
     */
    async deleteComment(owner, repo, commentId, signal) {
      return request('DELETE', `${repositoryPath(owner, repo)}/pulls/comments/${encodeSegment(commentId)}`, {
        signal,
        timeoutMs: 30_000,
      })
    },

    /**
     * Post one ordinary pull-request comment (GitCode `comment_type:
     * "pr_comment"`), e.g. the `/lgtm` approval command. The result is
     * returned as-is so the caller can reconcile a lost response against the
     * comment list before trying again.
     */
    async postPullComment(owner, repo, number, body, signal) {
      return request('POST', `${repositoryPath(owner, repo)}/pulls/${Number(number)}/comments`, {
        signal,
        body: JSON.stringify({ body: String(body) }),
        contentType: 'application/json',
        timeoutMs: 45_000,
      })
    },

    /**
     * Create one inline diff comment. The result is returned as-is so the
     * caller can reconcile success or failure against the comment list.
     */
    async postInlineComment(owner, repo, number, payload, signal) {
      const body = new URLSearchParams()
      body.set('body', String(payload.body))
      body.set('path', String(payload.path))
      body.set('position', String(payload.position))
      body.set('comment_type', 'diff_comment')
      return request('POST', `${repositoryPath(owner, repo)}/pulls/${Number(number)}/comments`, {
        signal,
        body: body.toString(),
        contentType: 'application/x-www-form-urlencoded',
        timeoutMs: 45_000,
      })
    },

    failureOf,
  }
}

export { DEFAULT_API_BASE }
