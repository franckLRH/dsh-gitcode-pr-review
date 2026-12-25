/**
 * Parse a short natural-language command from the PR review page into a
 * concrete action:
 *
 *   "RecSDK仓库，检视一下 3456、438 等 PR"   -> review Ascend/RecSDK #3456, #438
 *   "ops-rec 123 456 加分"                  -> post /lgtm on Ascend/ops-rec #123, #456
 *
 * The parser is intentionally deterministic (no model call): the command is
 * an alternate entry to the same page actions, so misunderstood free text
 * must fail with a clear message rather than guess and trigger writes.
 */

const REVIEW_PATTERNS = [
  /检视/, /审查/, /审阅/, /评审/, /审核/, /审一下/, /看一下/, /看下/, /看看/, /检查一下/, /检查下/, /查一下/, /过一下/,
  /\breview\b/i, /\bcr\b/i,
]
const LGTM_PATTERNS = [
  /加.{0,3}分/, /点.{0,2}赞/, /好评/, /\blgtm\b/i, /\/lgtm/i, /\bapprove\b/i,
]
const NUMBER_UNITS = /^(?:个|条|项|次|天|行|类|页|章|节|分|分钟|小时|周|月|日|年|%|％|倍|版|位|名|人|套)/
const MAX_NUMBERS = 100
// "719到743", "719-743", "719 ~ 743", "PR 719 to 743" and similar inclusive
// ranges. Hyphen ranges are excluded from date/version-looking tokens by the
// surrounding look-behind/look-ahead.
const RANGE_PATTERN = new RegExp(
  '(?<![\\dA-Za-z_/.-])(?:(?:#|PR\\s*#?|第)\\s*)?(\\d{1,6})\\s*(?:到|至|~|～|〜|—|–|－|-|\\bto\\b)\\s*(?:(?:#|PR\\s*#?|第)\\s*)?(\\d{1,6})(?![\\dA-Za-z_])',
  'gi',
)

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Match an ASCII token without matching it inside a longer word. */
function tokenPattern(token) {
  return new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, 'gi')
}

function hasAny(text, patterns) {
  return patterns.some((pattern) => pattern.test(text))
}

function extractNumbers(work) {
  // Mask complete dates (YYYY-MM-DD / YYYY/MM/DD) so their parts are never PR numbers or ranges.
  const source = work.replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g, (match) => ' '.repeat(match.length))
  // Ranges are expanded first and masked out of the text, so "719到743" is
  // not reduced to its two endpoints by the plain-number pass below.
  const collected = [] // { value, index } in text order; ranges sorted by value at their start
  const spans = []
  for (const match of source.matchAll(RANGE_PATTERN)) {
    const start = Number(match[1])
    const end = Number(match[2])
    const spanEnd = match.index + match[0].length
    const after = source.slice(spanEnd, spanEnd + 10).trimStart()
    const looksLikeDate = start >= 1900 && start <= 2100 && end >= 1 && end <= 12 && /[-－–—]/.test(match[0])
    if (looksLikeDate || NUMBER_UNITS.test(after)) {
      spans.push([match.index, spanEnd])
      continue
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0 || end <= 0) {
      spans.push([match.index, spanEnd])
      continue
    }
    if (start > end) {
      return { ok: false, error: `PR 范围 ${start} 到 ${end} 的起点大于终点，请改成从小到大的范围。` }
    }
    const count = end - start + 1
    if (count > MAX_NUMBERS) {
      return { ok: false, error: `PR 范围 ${start} 到 ${end} 共 ${count} 个 PR，超过一次最多 ${MAX_NUMBERS} 个的上限，请缩小范围。` }
    }
    for (let value = start; value <= end; value += 1) collected.push({ value, index: match.index })
    spans.push([match.index, spanEnd])
  }

  // Mask range text (keeping offsets stable) before looking for single numbers.
  let masked = source
  if (spans.length > 0) {
    const chars = source.split('')
    for (const [from, to] of spans) {
      for (let index = from; index < to; index += 1) chars[index] = ' '
    }
    masked = chars.join('')
  }
  for (const match of masked.matchAll(/\d+/g)) {
    const digits = match[0]
    const value = Number(digits)
    if (!Number.isSafeInteger(value) || value <= 0 || value > 9_999_999) continue
    const after = masked.slice(match.index + digits.length, match.index + digits.length + 6).trimStart()
    // "2 个 PR" / "22 类" / "10 分" are quantities, not pull request numbers.
    if (NUMBER_UNITS.test(after)) continue
    const before = masked.slice(Math.max(0, match.index - 4), match.index)
    // Version-like tokens (v2, 3.2.1) are not PR numbers.
    if (/[A-Za-z0-9_.-]$/.test(before) && /^[A-Za-z0-9_.-]/.test(after)) continue
    collected.push({ value, index: match.index })
  }

  collected.sort((left, right) => left.index - right.index || left.value - right.value)
  const numbers = []
  const seen = new Set()
  for (const item of collected) {
    if (seen.has(item.value)) continue
    seen.add(item.value)
    numbers.push(item.value)
  }
  if (numbers.length > MAX_NUMBERS) {
    return { ok: false, error: `一次最多处理 ${MAX_NUMBERS} 个 PR，当前指令包含 ${numbers.length} 个，请缩小范围。` }
  }
  return { ok: true, numbers }
}

function resolveRepo(text, repos, fallbackRepo) {
  const candidates = []
  for (const repo of repos) {
    const [owner, name] = repo.split('/')
    candidates.push({ token: repo, repo, rank: 2 })
    if (name) candidates.push({ token: name, repo, rank: 2 })
    if (owner) candidates.push({ token: owner, repo, rank: 1 })
  }
  candidates.sort((left, right) => right.token.length - left.token.length || right.rank - left.rank)
  let work = text
  const matchedRepos = []
  const ownerHits = new Set()
  for (const candidate of candidates) {
    const pattern = tokenPattern(candidate.token)
    if (!pattern.test(work)) continue
    pattern.lastIndex = 0
    if (candidate.rank === 1) {
      ownerHits.add(candidate.token.toLowerCase())
      continue
    }
    work = work.replace(pattern, ' ')
    if (!matchedRepos.includes(candidate.repo)) matchedRepos.push(candidate.repo)
  }
  if (matchedRepos.length > 1) {
    return { ok: false, error: `识别到多个仓库（${matchedRepos.join('、')}），请一次只处理一个仓库。` }
  }
  if (matchedRepos.length === 1) return { ok: true, repo: matchedRepos[0], work }
  // An explicitly named but unconfigured repository should not silently fall
  // back to the current page's repository.
  const explicitPath = text.match(/(?<![A-Za-z0-9_-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?![A-Za-z0-9_-])/)
  if (explicitPath !== null) {
    return { ok: false, error: `仓库「${explicitPath[1]}」不在插件配置里，请先在设置中添加该仓库。` }
  }
  // Only an owner was named (e.g. "Ascend 仓库"): resolve it only when unambiguous.
  if (ownerHits.size > 0) {
    const owned = repos.filter((repo) => ownerHits.has(repo.split('/')[0].toLowerCase()))
    if (owned.length === 1) return { ok: true, repo: owned[0], work }
    if (owned.length > 1) {
      return { ok: false, error: `「${owned[0].split('/')[0]}」下有多个仓库（${owned.join('、')}），请写明具体仓库名，如 ${owned[0].split('/')[1]}。` }
    }
  }
  const namedWarehouse = text.match(/([A-Za-z0-9_.-]+)\s*仓库/)
  if (namedWarehouse !== null) {
    return { ok: false, error: `仓库「${namedWarehouse[1]}」不在插件配置里，请检查仓库名或先在设置中添加该仓库。` }
  }
  if (typeof fallbackRepo === 'string' && repos.includes(fallbackRepo)) return { ok: true, repo: fallbackRepo, work }
  return { ok: false, error: '没有识别到仓库，请写明仓库名（如 RecSDK 或 Ascend/RecSDK），或先切换到目标仓库。' }
}

/**
 * @param {string} text
 * @param {{ repos?: string[], fallbackRepo?: string }} options
 * @returns {{ ok: true, intent: 'review' | 'lgtm', repo: string, numbers: number[] } | { ok: false, error: string }}
 */
export function parseCommand(text, options = {}) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '') return { ok: false, error: '请输入指令。' }
  const repos = (Array.isArray(options.repos) ? options.repos : []).filter((repo) => typeof repo === 'string' && repo.includes('/'))
  if (repos.length === 0) return { ok: false, error: '插件还没有配置仓库。' }

  const wantsReview = hasAny(raw, REVIEW_PATTERNS)
  const wantsLgtm = hasAny(raw, LGTM_PATTERNS)
  if (wantsReview && wantsLgtm) {
    return { ok: false, error: '指令里同时出现了「检视」和「加分」，请分开发送（例如单独发“检视一下…”或“加分”）。' }
  }
  if (!wantsReview && !wantsLgtm) {
    return { ok: false, error: '没有识别到要做什么。请写明「检视」或「加分」（/lgtm）。' }
  }
  const intent = wantsLgtm ? 'lgtm' : 'review'

  const repoResult = resolveRepo(raw, repos, options.fallbackRepo)
  if (!repoResult.ok) return { ok: false, error: repoResult.error }
  const extracted = extractNumbers(repoResult.work)
  if (!extracted.ok) return { ok: false, error: extracted.error }
  if (extracted.numbers.length === 0) {
    return { ok: false, error: `没有识别到 PR 编号。请在指令里写上 PR 号，例如“${repoResult.repo.split('/')[1]} 仓库，检视一下 123、456”。` }
  }
  return { ok: true, intent, repo: repoResult.repo, numbers: extracted.numbers }
}
