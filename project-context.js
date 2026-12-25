/**
 * Project-level context for a review.
 *
 * The diff and the changed files alone cannot tell whether a convention (for
 * example a copyright header on Markdown files) exists in the repository, or
 * how a symbol/env var referenced by the PR is actually parsed elsewhere.
 * This module reads a local git clone when one is available (fast `git grep`
 * and `git show` at the PR head), and falls back to the GitCode API for the
 * changed directories and files explicitly referenced by the PR.
 */

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const HEADER_LINE_LIMIT = 12
const HEADER_PATTERN = 'copyright|版权|spdx|licensed under'
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|tgz|whl|so|a|o|bin|jar|ttf|woff2?|mp4|mp3|wav|avi)$/i
const CODE_EXT_RE = /\.(?:py|pyi|c|cc|cpp|cxx|h|hh|hpp|cu|java|go|rs|ts|tsx|js|jsx|sh|bash|zsh|cmake)$/i
const DOC_EXT_RE = /\.(?:md|rst|txt|adoc)$/i
const CONFIG_EXT_RE = /\.(?:ya?ml|json|toml|ini|cfg|conf|sh)$/i
const ENV_TOKEN_RE = /\b[A-Z][A-Z0-9_]{3,}\b/g
const QUOTED_RE = /`([^`\n]{2,120})`/g
const PATH_TOKEN_RE = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g
const FILE_TOKEN_RE = /\b[A-Za-z0-9_-]+\.(?:md|py|sh|patch|ya?ml|json|cpp|cc|h|hpp|txt|log|csv)\b/gi
const STOP_TERMS = new Set([
  'TODO', 'FIXME', 'README', 'LICENSE', 'COPYRIGHT', 'NOTE', 'WARNING', 'ERROR', 'INFO', 'DEBUG',
  'TRUE', 'FALSE', 'NULL', 'NONE', 'JSON', 'HTTP', 'HTTPS', 'API', 'URL', 'PR', 'CI', 'CPU', 'GPU',
  'NPU', 'HBM', 'UB', 'KB', 'MB', 'GB', 'TB', 'OS', 'IO', 'ASCEND', 'PYTHON', 'TORCH', 'PATCH', 'MD',
  'MODE', 'MODES', 'VALUE', 'VALUES', 'RESULT', 'RESULTS', 'DEFAULT', 'ENABLE', 'DISABLE', 'CONFIG',
])
const STOP_CODE_WORDS = new Set([
  'return', 'import', 'from', 'class', 'def', 'none', 'true', 'false', 'print', 'assert', 'self',
  'pytest', 'torch', 'numpy', 'python', 'should', 'would', 'could', 'there', 'their', 'these',
  'those', 'which', 'while', 'where', 'value', 'values', 'error', 'errors', 'result', 'results',
  'string', 'number', 'default', 'enable', 'disable', 'enabled', 'disabled', 'config', 'public',
  'private', 'static', 'const', 'function', 'variable', 'comment', 'comments', 'readme', 'license',
  'copyright', 'report', 'summary', 'experimental', 'performance', 'baseline', 'optimized',
  'optimization', 'training', 'batch', 'batches', 'device', 'memory', 'cache', 'version', 'update',
  'updated', 'create', 'created', 'using', 'without', 'between', 'because', 'before', 'after',
  'during', 'against', 'through', 'include', 'including', 'allows', 'allow', 'check', 'checks',
])

function clipText(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 20))}\n...（已截断）`
}

function extensionOf(filePath) {
  const base = path.posix.basename(String(filePath || ''))
  if (base === '' || BINARY_EXT_RE.test(base)) return ''
  const index = base.lastIndexOf('.')
  if (index <= 0) return ''
  return base.slice(index).toLowerCase()
}

function pathPriority(filePath) {
  const value = String(filePath || '')
  if (CODE_EXT_RE.test(value)) return 0
  if (CONFIG_EXT_RE.test(value)) return 1
  if (DOC_EXT_RE.test(value)) return 2
  return 3
}

async function runGit(dir, args, options = {}) {
  const { stdout } = await execFileAsync('git', ['-C', dir, '-c', 'core.quotePath=false', ...args], {
    timeout: options.timeoutMs ?? 20_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    encoding: 'utf8',
  })
  return stdout
}

async function directoryExists(dir) {
  try {
    const stat = await fs.stat(dir)
    return stat.isDirectory()
  } catch {
    return false
  }
}

async function isGitRepository(dir) {
  if (!(await directoryExists(dir))) return false
  return directoryExists(path.join(dir, '.git'))
}

/**
 * Locate the local clone for one repository: explicit `localRepos` mapping
 * first, then `<root>/<name>` and `<root>/<name>-clone` under each root.
 */
export async function resolveLocalRepo(repo, settings = {}) {
  const explicit = settings.localRepos !== null && typeof settings.localRepos === 'object'
    ? settings.localRepos[repo]
    : undefined
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    const dir = explicit.trim()
    if (await isGitRepository(dir)) return { dir, source: 'config' }
  }
  const roots = Array.isArray(settings.localRepoRoots) ? settings.localRepoRoots : []
  const name = String(repo || '').split('/')[1] || ''
  if (name === '') return { dir: null, source: null }
  for (const root of roots) {
    if (typeof root !== 'string' || root.trim() === '') continue
    for (const candidateName of [name, `${name}-clone`]) {
      const dir = path.join(root.trim(), candidateName)
      if (await isGitRepository(dir)) return { dir, source: `root:${root}` }
    }
  }
  return { dir: null, source: null }
}

function parseGrep(output, prefix) {
  const matches = []
  for (const rawLine of String(output || '').split('\n')) {
    if (rawLine === '') continue
    let rest = rawLine
    if (typeof prefix === 'string' && prefix !== '' && rest.startsWith(prefix)) rest = rest.slice(prefix.length)
    const first = rest.indexOf(':')
    if (first <= 0) continue
    const second = rest.indexOf(':', first + 1)
    if (second <= first + 1) continue
    const file = rest.slice(0, first)
    const line = Number(rest.slice(first + 1, second))
    if (!Number.isInteger(line) || line <= 0) continue
    matches.push({ path: file, line, text: rest.slice(second + 1).trim() })
  }
  return matches
}

async function gitGrep(dir, ref, args, pathspec = []) {
  try {
    const output = await runGit(dir, ['grep', ...args, ref, '--', ...pathspec], { timeoutMs: 20_000 })
    return parseGrep(output, `${ref}:`)
  } catch (error) {
    // git grep exits 1 when there is no match.
    if (error !== null && typeof error === 'object' && Number(error.code) === 1) return []
    throw error
  }
}

async function firstLineAt(dir, ref, filePath) {
  try {
    const output = await runGit(dir, ['show', `${ref}:${filePath}`], { timeoutMs: 10_000 })
    return (output.split('\n')[0] || '').trim().slice(0, 120)
  } catch {
    return ''
  }
}

function addTerm(scores, raw, weight) {
  let term = String(raw ?? '').trim().replace(/^[`'"([{]+|[`'"\])},.;:]+$/g, '')
  if (term.length < 4 || term.length > 120) return
  if (!/^[A-Za-z_][A-Za-z0-9_./-]*$/.test(term)) return
  if (STOP_TERMS.has(term.toUpperCase())) return
  const baseWeight = term.includes('_') || term.includes('.') || term.includes('/') || term.length >= 9 ? weight : Math.max(1, weight - 3)
  scores.set(term, (scores.get(term) || 0) + baseWeight)
}

/**
 * Pick the terms from the PR that are worth looking up across the rest of the
 * repository: env vars, file references, quoted identifiers, and identifiers
 * added in code. Pure function so it can be unit tested.
 */
export function extractProjectTerms({ title = '', body = '', files = [], limit = 6 } = {}) {
  const scores = new Map()
  let addedText = ''
  for (const file of Array.isArray(files) ? files : []) {
    if (file === null || typeof file !== 'object' || file.deleted || typeof file.path !== 'string') continue
    const annotated = typeof file.annotated === 'string' ? file.annotated : ''
    const isCode = CODE_EXT_RE.test(file.path)
    for (const line of annotated.split('\n')) {
      if (!line.startsWith('+')) continue
      const content = line.replace(/^\+\s*\[L\d+\]\s?/, '').replace(/^\+\s?/, '')
      if (addedText.length < 40_000) addedText += `${content}\n`
      if (!isCode || content.length > 2_000) continue
      for (const match of content.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{5,}\b/g)) {
        const id = match[0]
        if (STOP_CODE_WORDS.has(id.toLowerCase())) continue
        const tail = content.slice(match.index + id.length).trimStart()
        if (id.includes('_') || /[a-z][A-Z]/.test(id) || tail.startsWith('(')) addTerm(scores, id, 2)
      }
    }
  }
  const rawText = `${title || ''}\n${body || ''}\n${addedText}`.slice(0, 80_000)
  for (const match of rawText.matchAll(QUOTED_RE)) {
    const span = match[1].trim()
    for (const piece of span.split(/[\s,，。；;（）()]+/)) {
      const eq = piece.indexOf('=')
      const token = (eq > 0 ? piece.slice(0, eq) : piece).trim()
      addTerm(scores, token, 10)
    }
  }
  for (const match of rawText.matchAll(ENV_TOKEN_RE)) {
    if (match[0].includes('_') || match[0].length >= 8) addTerm(scores, match[0], 6)
  }
  for (const match of rawText.matchAll(FILE_TOKEN_RE)) addTerm(scores, match[0], 7)
  for (const match of rawText.matchAll(PATH_TOKEN_RE)) addTerm(scores, match[0], 7)
  const max = Number.isInteger(limit) && limit > 0 ? limit : 6
  return [...scores.entries()]
    .sort((left, right) => right[1] - left[1] || right[0].length - left[0].length || left[0].localeCompare(right[0]))
    .slice(0, max)
    .map(([term]) => term)
}

function changedFileListOf(files) {
  return (Array.isArray(files) ? files : [])
    .filter((file) => file !== null && typeof file === 'object' && typeof file.path === 'string' && file.path !== '' && !file.deleted)
}

function changedExtensions(files) {
  const counts = new Map()
  for (const file of files) {
    const ext = extensionOf(file.path)
    if (ext === '') continue
    counts.set(ext, (counts.get(ext) || 0) + 1)
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 4)
    .map(([ext]) => ext)
}

async function buildConventionsLocal(dir, ref, tree, changed, changedPaths) {
  const exts = changedExtensions(changed)
  if (exts.length === 0) return ''
  const lines = ['### 同项目同类文件头部约定（基于仓库该 head 提交的现有文件）']
  for (const ext of exts) {
    const sameExt = tree.filter((item) => item.toLowerCase().endsWith(ext) && !changedPaths.has(item))
    if (sameExt.length === 0) {
      lines.push(`- ${ext}：仓库中没有其他同扩展名文件，无法用同项目文件核对约定。`)
      continue
    }
    const headerMatches = await gitGrep(dir, ref, ['-n', '-I', '-i', '-E', '-m', '1', '-e', HEADER_PATTERN], [`*${ext}`])
    const headerFiles = new Set(headerMatches.filter((match) => match.line <= HEADER_LINE_LIMIT).map((match) => match.path))
    lines.push(`- ${ext}：仓库其他同扩展名文件 ${sameExt.length} 个；前 ${HEADER_LINE_LIMIT} 行含版权/许可头（copyright/版权/SPDX/licensed under）的 ${headerFiles.size} 个。`)
    const examples = []
    for (const sample of sameExt.slice(0, 2)) {
      const firstLine = await firstLineAt(dir, ref, sample)
      if (firstLine !== '') examples.push(`\`${sample}\` 首行 "${firstLine.slice(0, 90)}"`)
    }
    if (examples.length > 0) lines.push(`  示例：${examples.join('；')}`)
    if (headerFiles.size > 0) lines.push(`  带版权头示例：${[...headerFiles].slice(0, 2).join('、')}`)
  }
  return lines.join('\n')
}

async function buildComplianceLocal(dir, ref, tree) {
  const rootLicenses = tree.filter((item) => !item.includes('/') && /^(?:LICENSE|COPYING|NOTICE)(?:\.|$)/i.test(item)).slice(0, 6)
  const configPaths = tree.filter((item) =>
    /^(?:\.pre-commit-config\.(?:ya?ml)|\.github\/|\.gitcode\/|\.gitee\/)/i.test(item) ||
    /(?:^|\/)(?:license|copyright|spdx)[^/]*\.(?:ya?ml|yml|json|toml|sh|py|cfg|ini)$/i.test(item),
  ).slice(0, 40)
  const lines = ['### 许可/合规配置扫描']
  lines.push(`- 根目录许可文件：${rootLicenses.length > 0 ? rootLicenses.join('、') : '未发现'}`)
  if (configPaths.length === 0) {
    lines.push('- 未发现 .pre-commit-config / .github / .gitcode / .gitee 等合规配置文件。')
    return lines.join('\n')
  }
  lines.push(`- 合规/CI 配置候选（共 ${configPaths.length} 个）：${configPaths.slice(0, 8).join('、')}${configPaths.length > 8 ? ' 等' : ''}`)
  const matches = await gitGrep(dir, ref, ['-n', '-I', '-i', '-E', '-m', '1', '-e', 'copyright|版权|spdx|license'], configPaths)
  if (matches.length === 0) {
    lines.push('- 在这些配置文件中未找到 copyright/版权/SPDX/license 相关规则。')
  } else {
    for (const match of matches.slice(0, 6)) {
      lines.push(`- 配置命中 \`${match.path}:${match.line}\`：${clipText(match.text.replace(/\s+/g, ' '), 160)}`)
    }
    if (matches.length > 6) lines.push(`- 另有 ${matches.length - 6} 处配置命中未列出。`)
  }
  return lines.join('\n')
}

async function buildTermMatchesLocal(dir, ref, terms, changedPaths) {
  if (terms.length === 0) return ''
  const lines = ['### 关键词在仓库其他文件中的出现（排除本 PR 变更文件；行首路径与行号可据此核对调用方/定义）']
  for (const term of terms) {
    let matches = []
    try {
      matches = await gitGrep(dir, ref, ['-n', '-I', '-F', '-m', '3', '-e', term], [])
    } catch {
      matches = []
    }
    const selected = []
    const perFile = new Map()
    const sorted = matches
      .filter((match) => !changedPaths.has(match.path))
      .sort((left, right) => pathPriority(left.path) - pathPriority(right.path) || left.path.localeCompare(right.path) || left.line - right.line)
    for (const match of sorted) {
      const seen = perFile.get(match.path) || 0
      if (seen >= 2) continue
      perFile.set(match.path, seen + 1)
      selected.push(match)
      if (selected.length >= 4) break
    }
    if (selected.length === 0) {
      lines.push(`- \`${term}\`：仓库其他文件中未找到。`)
      continue
    }
    lines.push(`- \`${term}\`：`)
    for (const match of selected) {
      lines.push(`  - \`${match.path}:${match.line}\`：${clipText(match.text.replace(/\s+/g, ' '), 240)}`)
    }
  }
  return lines.join('\n')
}

function buildSiblingSection(tree, changed, changedPaths) {
  const lines = []
  const seenDirs = new Set()
  for (const file of changed) {
    const dir = path.posix.dirname(file.path)
    if (seenDirs.has(dir) || seenDirs.size >= 5) continue
    seenDirs.add(dir)
    const siblings = tree.filter((item) => !changedPaths.has(item) && path.posix.dirname(item) === dir).slice(0, 8)
    if (siblings.length === 0) continue
    lines.push(`- \`${dir === '.' ? './' : `${dir}/`}\`：${siblings.join('、')}`)
  }
  return lines.length > 0 ? `### 变更文件同目录的其他文件\n${lines.join('\n')}` : ''
}

async function buildLocalProjectContext({ repo, owner, name, settings, pull, files, dir, ref }) {
  const changed = changedFileListOf(files)
  const changedPaths = new Set(changed.map((file) => file.path))
  const tree = (await runGit(dir, ['ls-tree', '-r', '--name-only', ref]))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const sections = []
  sections.push(await buildConventionsLocal(dir, ref, tree, changed, changedPaths))
  sections.push(await buildComplianceLocal(dir, ref, tree))
  const terms = extractProjectTerms({
    title: pull?.title || '',
    body: pull?.body || '',
    files,
    limit: settings.projectSearchTerms,
  })
  sections.push(await buildTermMatchesLocal(dir, ref, terms, changedPaths))
  sections.push(buildSiblingSection(tree, changed, changedPaths))
  const intro = [
    '## 项目上下文（非本 PR 变更，用于核对同项目约定、调用方与可达性）',
    `- 来源：本地 git clone \`${dir}\`，head = ${ref}`,
    '- 说明：以下内容来自该 head 提交上的仓库文件，不是本 PR 的改动，也不能作为行内评论锚点；用于核对同项目约定、符号定义/调用点、文档引用。若下方信息不足以证明结论，请写入 verified 说明缺少什么，不要把猜测写成缺陷。',
  ].join('\n')
  const body = sections.filter((section) => typeof section === 'string' && section.trim() !== '').join('\n\n')
  const maxChars = Number.isInteger(settings.maxProjectContextChars) && settings.maxProjectContextChars > 0
    ? settings.maxProjectContextChars
    : 18_000
  return {
    available: true,
    source: 'local',
    repo,
    localRepo: dir,
    text: clipText(`${intro}\n\n${body}`, maxChars),
  }
}

function referencedPathsOf({ title, body, files }) {
  const text = `${title || ''}\n${body || ''}\n${changedFileListOf(files).map((file) => file.annotated || '').join('\n')}`
  const found = new Set()
  for (const match of text.matchAll(PATH_TOKEN_RE)) found.add(match[0].replace(/^\.\//, ''))
  for (const match of text.matchAll(FILE_TOKEN_RE)) found.add(match[0])
  return [...found].filter((item) => item.length >= 4 && !BINARY_EXT_RE.test(item)).slice(0, 6)
}

async function buildApiProjectContext({ client, repo, owner, name, settings, pull, files, headSha, signal }) {
  const changed = changedFileListOf(files)
  const changedPaths = new Set(changed.map((file) => file.path))
  const maxChars = Number.isInteger(settings.maxProjectContextChars) && settings.maxProjectContextChars > 0
    ? settings.maxProjectContextChars
    : 18_000
  const intro = [
    '## 项目上下文（API 回退，非本 PR 变更）',
    `- 来源：GitCode contents API，head = ${headSha || '（未知）'}`,
    '- 未找到可用的本地 git clone（或本地 clone 缺少该 head 提交），因此没有做全仓库约定抽样和关键词搜索；以下是变更文件所在目录的抽查和 PR 中显式引用文件的读取。若仍不足以核对调用方/约定，请写入 verified 说明需要什么材料，不要猜测。',
  ].join('\n')
  const sections = []
  const exts = changedExtensions(changed)
  const sampleByExt = new Map()
  const dirs = [...new Set(changed.map((file) => path.posix.dirname(file.path)))].slice(0, 5)
  if (typeof client.listDirectory === 'function') {
    for (const dir of dirs) {
      try {
        const entries = await client.listDirectory(owner, name, dir === '.' ? '' : dir, headSha, signal)
        for (const entry of Array.isArray(entries) ? entries : []) {
          if (!entry || entry.type !== 'file' || changedPaths.has(entry.path)) continue
          const ext = extensionOf(entry.path)
          if (!exts.includes(ext)) continue
          const list = sampleByExt.get(ext) || []
          if (list.length >= 8) continue
          list.push(entry.path)
          sampleByExt.set(ext, list)
        }
      } catch {
        // A directory listing failure only narrows the fallback context.
      }
    }
  }
  if (sampleByExt.size > 0) {
    const lines = ['### 同项目同类文件头部抽查（仅变更文件所在目录）']
    for (const ext of exts) {
      const samples = sampleByExt.get(ext) || []
      if (samples.length === 0) continue
      let withHeader = 0
      for (const sample of samples.slice(0, 5)) {
        let text = null
        try {
          text = await client.getContents(owner, name, sample, headSha, signal)
        } catch {
          text = null
        }
        if (typeof text !== 'string') continue
        if (HEADER_PATTERN_RE.test(text.split('\n').slice(0, HEADER_LINE_LIMIT).join('\n'))) withHeader += 1
      }
      lines.push(`- ${ext}：抽查 ${Math.min(samples.length, 5)} 个同目录/同类文件，前 ${HEADER_LINE_LIMIT} 行含版权/许可头的 ${withHeader} 个（未扫描全仓库）。`)
    }
    if (lines.length > 1) sections.push(lines.join('\n'))
  }
  const referenced = referencedPathsOf({ title: pull?.title, body: pull?.body, files })
  if (referenced.length > 0) {
    const lines = ['### PR 中显式引用的仓库文件（API 直接读取，截取前 80 行）']
    for (const filePath of referenced) {
      try {
        const text = await client.getContents(owner, name, filePath, headSha, signal)
        if (typeof text === 'string') {
          const excerpt = text.split('\n').slice(0, 80).join('\n')
          lines.push(`#### ${filePath}\n${clipText(excerpt, 2000)}`)
        } else {
          lines.push(`- \`${filePath}\`：在当前 head 中未找到（路径可能不完整或不在该仓库）。`)
        }
      } catch {
        lines.push(`- \`${filePath}\`：读取失败。`)
      }
    }
    sections.push(lines.join('\n'))
  }
  const body = sections.filter((section) => typeof section === 'string' && section.trim() !== '').join('\n\n')
  return {
    available: body !== '',
    source: 'api',
    repo,
    text: clipText(body === '' ? intro : `${intro}\n\n${body}`, maxChars),
  }
}

const HEADER_PATTERN_RE = new RegExp(HEADER_PATTERN, 'i')

/**
 * Build the project context section for one PR review. Never throws for a
 * missing/broken clone: it falls back to the API and says what is missing.
 */
export async function buildProjectContext(options = {}) {
  const { client, settings = {}, owner, name, pull, files, headSha, signal } = options
  const repo = `${owner}/${name}`
  const local = await resolveLocalRepo(repo, settings)
  if (local.dir !== null && typeof headSha === 'string' && headSha !== '') {
    try {
      await runGit(local.dir, ['cat-file', '-e', `${headSha}^{commit}`], { timeoutMs: 10_000 })
      return await buildLocalProjectContext({ repo, owner, name, settings, pull, files, dir: local.dir, ref: headSha })
    } catch {
      // Missing head commit or unreadable clone: fall through to the API.
    }
  }
  try {
    return await buildApiProjectContext({ client, repo, owner, name, settings, pull, files, headSha, signal })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      available: false,
      source: 'none',
      repo,
      text: `## 项目上下文\n- 读取项目上下文失败：${message}。本次只有 PR diff 与变更文件内容；无法核对同项目约定或仓库其他代码，请在 findings 前把这一点写入 verified，不要猜测。`,
    }
  }
}
