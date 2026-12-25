/**
 * Pure aggregation of the local review state into the headline metrics the
 * page shows above the PR list.
 */

function count(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0
}

const SEVERITY_ORDER = ['P0', 'P1', 'P2', 'P3']

/**
 * Increment `map[key]`, creating it at 0.
 */
function bump(map, key) {
  if (typeof key !== 'string' || key === '') return
  map[key] = (map[key] || 0) + 1
}

/**
 * The `HH:MM:SS` part of an ISO timestamp, or '' when it cannot be read.
 */
function hourOf(value) {
  if (typeof value !== 'string') return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : String(date.getHours()).padStart(2, '0')
}

/** Top entries of a count map, most frequent first, capped to `limit`. */
function topEntries(map, limit) {
  return Object.entries(map)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([name, value]) => ({ name, value }))
}

/** Histogram bins as `{ label, value }` in the order the labels are given. */
function histogram(map, labels) {
  return labels.map((label) => ({ label, value: map[label] || 0 }))
}

/**
 * Aggregate the local review state into the overview's figures and charts.
 * @param {{ reviews?: Record<string, unknown>, failures?: unknown[] }} state
 */
export function computeStats(state) {
  const reviews = state !== null && typeof state === 'object' && state.reviews !== null &&
      typeof state.reviews === 'object' && !Array.isArray(state.reviews)
    ? Object.values(state.reviews)
    : []
  const stats = {
    reviewedPrs: 0,
    repos: 0,
    files: 0,
    additions: 0,
    deletions: 0,
    lines: 0,
    findings: 0,
    rejected: 0,
    published: 0,
    questions: 0,
    durationMs: 0,
    failures: 0,
    lastReviewedAt: null,
    // Outcome figures
    cleanPrs: 0,
    stalePrs: 0,
    highSeverity: 0,
    p0: 0,
    p1: 0,
    p2: 0,
    p3: 0,
    draft: 0,
    // Charts
    severity: [{ label: 'P0', value: 0 }, { label: 'P1', value: 0 }, { label: 'P2', value: 0 }, { label: 'P3', value: 0 }],
    categories: [],
    repoList: [],
    models: [],
    hours: Array.from({ length: 24 }, (_, hour) => ({ label: String(hour), value: 0 })),
    days: [],
  }
  const repoSet = new Set()
  const categoryCounts = {}
  const repoCounts = {}
  const repoLines = {}
  const modelCounts = {}
  const hourCounts = {}
  const dayCounts = {}
  for (const record of reviews) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) continue
    stats.reviewedPrs += 1
    if (typeof record.repo === 'string' && record.repo !== '') {
      repoSet.add(record.repo)
      bump(repoCounts, record.repo)
    }
    const model = typeof record.model === 'string' && record.model !== '' ? record.model : 'unknown'
    bump(modelCounts, model)
    // Lines and files the review actually covered; older records without the
    // reviewed fields fall back to the pull request totals.
    const reviewedFiles = Number(record.reviewedFiles)
    const reviewedAdditions = Number(record.reviewedAdditions)
    const reviewedDeletions = Number(record.reviewedDeletions)
    const hasReviewed = Number.isFinite(reviewedFiles) && Number.isFinite(reviewedAdditions) && Number.isFinite(reviewedDeletions)
    stats.files += hasReviewed ? count(reviewedFiles) : count(record.files)
    stats.additions += hasReviewed ? count(reviewedAdditions) : count(record.additions)
    stats.deletions += hasReviewed ? count(reviewedDeletions) : count(record.deletions)
    stats.durationMs += count(record.durationMs)
    const allFindings = Array.isArray(record.findings) ? record.findings : []
    const findings = allFindings.filter((finding) => finding !== null && typeof finding === 'object' && finding.status !== 'rejected')
    stats.rejected += allFindings.length - findings.length
    stats.findings += findings.length
    let highInRecord = 0
    if (record.state === 'stale' || record.stale === true) stats.stalePrs += 1
    for (const finding of findings) {
      if (finding.status === 'published') stats.published += 1
      else if (finding.status === 'draft') stats.draft += 1
      if (Array.isArray(finding.questions)) stats.questions += finding.questions.length
      const severity = SEVERITY_ORDER.includes(finding.severity) ? finding.severity : 'P3'
      if (severity === 'P0' || severity === 'P1') {
        stats.highSeverity += 1
        highInRecord += 1
      }
      stats[severity.toLowerCase()] += 1
      bump(categoryCounts, finding.category)
    }
    // A pull request counts as clean when no high-severity finding was raised.
    if (highInRecord === 0) stats.cleanPrs += 1
    if (typeof record.reviewedAt === 'string' &&
        (stats.lastReviewedAt === null || record.reviewedAt > stats.lastReviewedAt)) {
      stats.lastReviewedAt = record.reviewedAt
    }
    const hour = hourOf(record.reviewedAt)
    if (hour !== '') bump(hourCounts, hour)
    if (typeof record.reviewedAt === 'string' && !Number.isNaN(Date.parse(record.reviewedAt))) {
      bump(dayCounts, record.reviewedAt.slice(0, 10))
    }
  }
  stats.lines = stats.additions + stats.deletions
  stats.repos = repoSet.size
  for (const record of reviews) {
    if (record === null || typeof record !== 'object') continue
    const reviewedLines = count(record.reviewedAdditions) + count(record.reviewedDeletions)
    const lines = Number.isFinite(Number(record.reviewedAdditions)) ? reviewedLines : count(record.additions) + count(record.deletions)
    if (typeof record.repo === 'string' && record.repo !== '') repoLines[record.repo] = (repoLines[record.repo] || 0) + lines
  }
  stats.publishedRate = ratio(stats.published, stats.findings)
  stats.highRate = ratio(stats.highSeverity, stats.findings)
  stats.cleanRate = ratio(stats.cleanPrs, stats.reviewedPrs)
  stats.severity = histogram(
    Object.fromEntries(SEVERITY_ORDER.map((severity) => [severity, stats[severity.toLowerCase()]])),
    SEVERITY_ORDER,
  )
  stats.categories = topEntries(categoryCounts, 6)
  stats.models = topEntries(modelCounts, 4)
  stats.repoList = Object.entries(repoCounts)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([name, value]) => ({ name, value, lines: repoLines[name] || 0 }))
  stats.hours = histogram(hourCounts, Array.from({ length: 24 }, (_, hour) => String(hour)))
  const days = Object.keys(dayCounts).sort()
  stats.days = days.slice(-14).map((label) => ({ label, value: dayCounts[label] }))
  stats.failures = state !== null && typeof state === 'object' && Array.isArray(state.failures)
    ? state.failures.length
    : 0
  return stats
}

/** Percentage share of `part` in `whole`, rounded; 0 when `whole` is 0. */
function ratio(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 100) : 0
}

/** The fields of a fresh statistics object, for tests and empty states. */
export function emptyStats() {
  return computeStats(null)
}
