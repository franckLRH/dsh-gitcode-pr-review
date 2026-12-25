/**
 * Pure list query helpers for the PR list: keyword search, date range and
 * sorting. Kept free of I/O so they can be unit-tested directly.
 */

export const SORT_OPTIONS = Object.freeze([
  'open-first',
  'updated-desc',
  'updated-asc',
  'created-desc',
  'created-asc',
  'number-desc',
  'number-asc',
  'lines-desc',
  'findings-desc',
])

export const DATE_FIELDS = Object.freeze(['updated', 'created'])

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/** A local-time Date at the start of a `YYYY-MM-DD` day, or null when the value is not a real date. */
function dayStart(value) {
  if (typeof value !== 'string') return null
  const match = DATE_RE.exec(value.trim())
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day, 0, 0, 0, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
  return date
}

function dayEnd(value) {
  const date = dayStart(value)
  if (date === null) return null
  date.setHours(23, 59, 59, 999)
  return date
}

function isValidDate(value) {
  return dayStart(value) !== null
}

/**
 * Normalize raw query parameters into a bounded list query.
 * @param {{ q?: unknown, sort?: unknown, field?: unknown, from?: unknown, to?: unknown }} input
 */
export function normalizeListQuery(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  return {
    q: typeof source.q === 'string' ? source.q.trim().slice(0, 200) : '',
    sort: SORT_OPTIONS.includes(source.sort) ? source.sort : 'number-desc',
    field: DATE_FIELDS.includes(source.field) ? source.field : 'created',
    from: isValidDate(source.from) ? source.from.trim() : '',
    to: isValidDate(source.to) ? source.to.trim() : '',
  }
}

/**
 * The inclusive local-day bounds of a normalized list query as ISO instants,
 * for passing to GitCode's created_after/created_before or since/updated_before.
 * Null when that end is open.
 * @param {{ field?: string, from?: string, to?: string }} query
 */
export function listDateBounds(query = {}) {
  const normalized = normalizeListQuery(query)
  const from = normalized.from === '' ? null : dayStart(normalized.from)
  const to = normalized.to === '' ? null : dayEnd(normalized.to)
  return {
    field: normalized.field,
    after: from === null ? null : from.toISOString(),
    before: to === null ? null : to.toISOString(),
  }
}

function linesOf(item) {
  return (Number(item?.additions) || 0) + (Number(item?.deletions) || 0)
}

function findingsOf(item) {
  const review = item?.review
  return review !== null && review !== undefined ? (Number(review.findingsCount) || 0) : -1
}

function timeOf(item, field) {
  const raw = field === 'created' ? item?.createdAt : item?.updatedAt
  const value = typeof raw === 'string' ? Date.parse(raw) : NaN
  return Number.isNaN(value) ? null : value
}

function compareBy(sort) {
  if (sort === 'open-first') {
    // What can still be reviewed comes first; merged and closed follow, each
    // group newest-created first — the same time the rows display.
    const rank = (item) => (item?.state === 'merged' ? 2 : item?.state === 'closed' ? 1 : 0)
    return (left, right) => {
      const byState = rank(left) - rank(right)
      if (byState !== 0) return byState
      return (timeOf(right, 'created') ?? 0) - (timeOf(left, 'created') ?? 0)
    }
  }
  const [field, direction] = sort.split('-')
  const sign = direction === 'asc' ? 1 : -1
  switch (field) {
    case 'created':
      return (left, right) => sign * ((timeOf(left, 'created') ?? 0) - (timeOf(right, 'created') ?? 0))
    case 'number':
      return (left, right) => sign * ((Number(left.number) || 0) - (Number(right.number) || 0))
    case 'lines':
      return (left, right) => sign * (linesOf(left) - linesOf(right))
    case 'findings':
      return (left, right) => sign * (findingsOf(left) - findingsOf(right))
    case 'updated':
    default:
      return (left, right) => sign * ((timeOf(left, 'updated') ?? 0) - (timeOf(right, 'updated') ?? 0))
  }
}

/**
 * Filter and sort one repository's pull request rows.
 * @param {readonly object[]} prs
 * @param {{ q: string, sort: string, field: string, from: string, to: string }} query
 * @returns {object[]} a new array; the input is not modified
 */
export function applyListQuery(prs, query) {
  const list = Array.isArray(prs) ? prs : []
  const normalized = normalizeListQuery(query)
  const needle = normalized.q.toLowerCase()
  const fromTime = normalized.from === '' ? null : dayStart(normalized.from).getTime()
  const toTime = normalized.to === '' ? null : dayEnd(normalized.to).getTime()
  const filtered = list.filter((item) => {
    if (item === null || typeof item !== 'object') return false
    if (needle !== '') {
      const haystack = [
        `#${item.number}`,
        String(item.number ?? ''),
        String(item.title ?? ''),
        String(item.author ?? ''),
        String(item.headRef ?? ''),
        String(item.baseRef ?? ''),
      ].join(' ').toLowerCase()
      if (!haystack.includes(needle)) return false
    }
    if (fromTime !== null || toTime !== null) {
      const time = timeOf(item, normalized.field)
      if (time === null) return false
      if (fromTime !== null && time < fromTime) return false
      if (toTime !== null && time > toTime) return false
    }
    return true
  })
  const compare = compareBy(normalized.sort)
  return filtered
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const result = compare(left.item, right.item)
      if (result !== 0) return result
      const byNumber = (Number(right.item.number) || 0) - (Number(left.item.number) || 0)
      return byNumber !== 0 ? byNumber : left.index - right.index
    })
    .map((entry) => entry.item)
}
