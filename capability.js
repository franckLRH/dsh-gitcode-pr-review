/**
 * Review capability: the plugin is the framework, the review standard comes
 * from a skill stored in the plugin's own skill library.
 *
 * Imported skill folders live under `<stateDir>/skills/<name>/` and are the
 * only source of review rules. A skill's `SKILL.md` body and its reference
 * files replace the built-in rule/defect prompts that earlier versions
 * bundled; the framework contract (`prompts/skill-contract.md`) and the
 * accumulated false-positive rules (`prompts/false-positive-patterns.md`)
 * stay with the framework and always apply.
 */

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,119}$/
const SKIP_REFERENCES = new Set(['workflow.md'])
const SKILL_CONTENT_LIMIT = 80_000
const REFERENCE_FILE_LIMIT = 40_000
const REFERENCE_TOTAL_LIMIT = 60_000
const MAX_REFERENCES = 12
const COPY_SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store'])
const MAX_COPY_FILES = 1000
const MAX_COPY_BYTES = 20 * 1024 * 1024

let questionBaseCache = null
let frameworkPromptCache = null

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function clip(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 24))}\n...（已截断，原长 ${value.length} 字符）`
}

function expandDir(value) {
  const text = String(value ?? '').trim()
  if (text === '~') return os.homedir()
  if (text.startsWith('~/')) return path.join(os.homedir(), text.slice(2))
  return text
}

async function readPromptFile(name) {
  return fs.readFile(new URL(`./prompts/${name}`, import.meta.url), 'utf8')
}

/** The plugin-owned skill library directory. */
export function libraryRootOf(settings = {}) {
  const stateDir = typeof settings?.stateDir === 'string' && settings.stateDir.trim() !== ''
    ? expandDir(settings.stateDir)
    : path.join(os.homedir(), '.dsh', 'gitcode-pr-review')
  return path.join(stateDir, 'skills')
}

/* ------------------------------------------------ SKILL.md parsing */

function unquoteYaml(value) {
  const text = String(value ?? '').trim()
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    try {
      return text.startsWith('"') ? JSON.parse(text) : text.slice(1, -1).replace(/''/g, "'")
    } catch {
      return text.slice(1, -1)
    }
  }
  return text
}

/**
 * Parse a SKILL.md text into `{ name, description, content }`, or null when the
 * frontmatter is missing or invalid. Handles inline values and `>` / `|` block
 * scalars (used by the review-skill description) without a full YAML parser.
 */
export function parseSkillText(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length === 0 || lines[0].trim() !== '---') return null
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      end = index
      break
    }
  }
  if (end < 0) return null
  const meta = {}
  const front = lines.slice(1, end)
  for (let index = 0; index < front.length; index += 1) {
    const line = front[index]
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1]
    const raw = match[2]
    let value = raw
    if (/^[>|][+-]?$/.test(raw.trim())) {
      const style = raw.trim()[0]
      const collected = []
      let next = index + 1
      for (; next < front.length; next += 1) {
        const candidate = front[next]
        if (candidate.trim() === '') {
          collected.push('')
          continue
        }
        if (!/^\s+/.test(candidate)) break
        collected.push(candidate.replace(/^\s{1,2}/, ''))
      }
      value = style === '>' ? collected.join(' ').replace(/\s+/g, ' ').trim() : collected.join('\n').trim()
      index = next - 1
    } else {
      value = unquoteYaml(raw)
    }
    meta[key] = value
  }
  const name = typeof meta.name === 'string' ? meta.name.trim() : ''
  const description = typeof meta.description === 'string' ? meta.description.trim() : ''
  const body = lines.slice(end + 1).join('\n').trim()
  if (!SKILL_NAME_RE.test(name) || body === '') return null
  return { name, description, content: body }
}

async function readSkillFile(filePath) {
  try {
    const stat = await fs.stat(filePath)
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null
    return parseSkillText(await fs.readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

async function readManagedSkill(root, name) {
  if (typeof name !== 'string' || !SKILL_NAME_RE.test(name)) return null
  const resolvedRoot = path.resolve(root)
  const dir = path.resolve(resolvedRoot, name)
  if (!dir.startsWith(`${resolvedRoot}${path.sep}`)) return null
  const filePath = path.join(dir, 'SKILL.md')
  const parsed = await readSkillFile(filePath)
  if (parsed === null || parsed.name !== name) return null
  return {
    name: parsed.name,
    description: parsed.description,
    content: parsed.content,
    path: filePath,
    resourceBase: { kind: 'directory', path: dir },
  }
}

async function scanLibrary(root) {
  let entries = []
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return []
    throw error
  }
  const items = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue
    const skill = await readManagedSkill(root, entry.name)
    if (skill !== null) items.push(skill)
  }
  return items
}

/** Managed skills for the settings list and the page picker. Never throws. */
export async function listLibrarySkills(settings = {}) {
  const root = libraryRootOf(settings)
  try {
    const items = await scanLibrary(root)
    return {
      root,
      items: items.map((item) => ({ name: item.name, description: item.description, path: item.path })),
      error: null,
    }
  } catch (error) {
    return { root, items: [], error: errorMessage(error) }
  }
}

/* ------------------------------------------------ import and remove */

async function existsDirectory(dir) {
  try {
    return (await fs.stat(dir)).isDirectory()
  } catch {
    return false
  }
}

async function copyFileLimited(source, target, state) {
  const stat = await fs.stat(source)
  state.files += 1
  state.bytes += stat.size
  if (state.files > MAX_COPY_FILES) throw new Error(`文件数量超过上限 ${MAX_COPY_FILES}`)
  if (state.bytes > MAX_COPY_BYTES) throw new Error('目录总大小超过 20MB 上限')
  await fs.copyFile(source, target)
}

async function copyDirectory(source, target, state) {
  await fs.mkdir(target, { recursive: true })
  const entries = await fs.readdir(source, { withFileTypes: true })
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (COPY_SKIP_NAMES.has(entry.name)) continue
    const sourcePath = path.join(source, entry.name)
    const targetPath = path.join(target, entry.name)
    if (entry.isSymbolicLink()) {
      let stat = null
      try {
        stat = await fs.stat(sourcePath)
      } catch {
        continue
      }
      if (stat.isFile()) await copyFileLimited(sourcePath, targetPath, state)
      continue
    }
    if (entry.isDirectory()) {
      await copyDirectory(sourcePath, targetPath, state)
      continue
    }
    if (entry.isFile()) await copyFileLimited(sourcePath, targetPath, state)
  }
}

/** Remove all imported skill folders first, then copy the staged directory. */
async function replaceSkillDirectory(staging, target) {
  const backup = `${target}.old-${randomUUID()}`
  let movedOld = false
  try {
    await fs.stat(target)
    await fs.rename(target, backup)
    movedOld = true
  } catch {
    movedOld = false
  }
  try {
    await fs.rename(staging, target)
  } catch (error) {
    if (movedOld) await fs.rename(backup, target).catch(() => {})
    throw error
  }
  if (movedOld) await fs.rm(backup, { recursive: true, force: true }).catch(() => {})
}

/**
 * Import one skill folder (a directory containing SKILL.md) or a parent folder
 * whose direct children are skill folders. Each skill is copied into the
 * plugin-owned library under its frontmatter name; an existing skill with the
 * same name is replaced. Returns `{ sourcePath, imported, errors, libraryRoot }`.
 */
export async function importSkillFolders(options = {}) {
  const { settings, sourcePath } = options
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') throw new Error('没有选择 Skill 文件夹')
  const source = path.resolve(expandDir(sourcePath))
  let sourceStat
  try {
    sourceStat = await fs.stat(source)
  } catch {
    throw new Error(`文件夹不存在：${source}`)
  }
  if (!sourceStat.isDirectory()) throw new Error(`不是文件夹：${source}`)
  const candidates = []
  if (await fs.stat(path.join(source, 'SKILL.md')).then((stat) => stat.isFile()).catch(() => false)) {
    candidates.push(source)
  } else {
    let entries = []
    try {
      entries = await fs.readdir(source, { withFileTypes: true })
    } catch (error) {
      throw new Error(`无法读取文件夹：${errorMessage(error)}`)
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const dir = path.join(source, entry.name)
      if (await fs.stat(path.join(dir, 'SKILL.md')).then((stat) => stat.isFile()).catch(() => false)) candidates.push(dir)
    }
  }
  if (candidates.length === 0) throw new Error(`所选文件夹里没有 SKILL.md：${source}`)
  const root = libraryRootOf(settings)
  const resolvedRoot = path.resolve(root)
  await fs.mkdir(resolvedRoot, { recursive: true })
  const imported = []
  const errors = []
  for (const candidate of candidates) {
    let parsed
    try {
      parsed = await readSkillFile(path.join(candidate, 'SKILL.md'))
    } catch (error) {
      errors.push(`${path.basename(candidate)}：${errorMessage(error)}`)
      continue
    }
    if (parsed === null) {
      errors.push(`${path.basename(candidate)}：SKILL.md 缺少合法的 name/description 或正文`)
      continue
    }
    const resolvedCandidate = path.resolve(candidate)
    if (resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)) {
      errors.push(`Skill「${parsed.name}」已经在插件 Skill 库内，跳过`)
      continue
    }
    const staging = path.join(resolvedRoot, `.import-${randomUUID()}`)
    try {
      await copyDirectory(resolvedCandidate, staging, { files: 0, bytes: 0 })
      const target = path.join(resolvedRoot, parsed.name)
      const replaced = await existsDirectory(target)
      await replaceSkillDirectory(staging, target)
      imported.push({ name: parsed.name, description: parsed.description, replaced })
    } catch (error) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {})
      errors.push(`${parsed.name || path.basename(candidate)}：导入失败（${errorMessage(error)}）`)
    }
  }
  return { sourcePath: source, imported, errors, libraryRoot: resolvedRoot }
}

/** Remove one managed skill folder. Returns whether it existed. */
export async function removeLibrarySkill(options = {}) {
  const { settings, name } = options
  if (typeof name !== 'string' || !SKILL_NAME_RE.test(name)) throw new Error('Skill 名称无效')
  const root = path.resolve(libraryRootOf(settings))
  const target = path.resolve(root, name)
  if (!target.startsWith(`${root}${path.sep}`)) throw new Error('Skill 路径无效')
  if (!(await existsDirectory(target))) return { removed: false, name }
  await fs.rm(target, { recursive: true, force: true })
  return { removed: true, name }
}

/* ------------------------------------------------ selection and resolution */

function requestedSkillOf(settings = {}) {
  const preference = typeof settings.reviewSkillPreference === 'string' ? settings.reviewSkillPreference.trim() : ''
  if (preference !== '') return preference
  return typeof settings.reviewSkill === 'string' ? settings.reviewSkill.trim() : ''
}

/**
 * Resolve which managed skill this review uses: page preference first, then
 * the plugin config's `reviewSkill`, then the first library skill. A requested
 * but missing skill falls back to the first available skill and records why.
 */
async function resolveLibrarySkill(settings = {}) {
  const root = libraryRootOf(settings)
  const requested = requestedSkillOf(settings)
  let items
  try {
    items = await scanLibrary(root)
  } catch (error) {
    return { skill: null, items: [], root, requested, fallbackReason: `读取 Skill 库失败：${errorMessage(error)}` }
  }
  if (items.length === 0) {
    return {
      skill: null,
      items,
      root,
      requested,
      fallbackReason: requested !== ''
        ? `未找到 Skill「${requested}」，且插件 Skill 库为空（${root}）`
        : `插件 Skill 库为空（${root}），请先在「设置」里通过文件夹选择添加 Skill`,
    }
  }
  if (requested !== '') {
    const exact = items.find((item) => item.name === requested)
    if (exact !== undefined) return { skill: exact, items, root, requested, fallbackReason: null }
    return {
      skill: items[0],
      items,
      root,
      requested,
      fallbackReason: `未找到 Skill「${requested}」，已改用「${items[0].name}」`,
    }
  }
  return { skill: items[0], items, root, requested: '', fallbackReason: null }
}

/**
 * Describe the active review capability without assembling the prompt: used
 * by the config route and the agent tool.
 */
export async function inspectReviewCapability(options = {}) {
  const { settings } = options
  const resolved = await resolveLibrarySkill(settings)
  if (resolved.skill === null) {
    return {
      source: 'none',
      requested: resolved.requested,
      name: null,
      path: null,
      references: [],
      fallbackReason: resolved.fallbackReason,
      libraryRoot: resolved.root,
    }
  }
  const references = await candidateReferencePaths(resolved.skill.resourceBase.path, settings)
  return {
    source: 'skill',
    requested: resolved.requested,
    name: resolved.skill.name,
    path: resolved.skill.path,
    references,
    fallbackReason: resolved.fallbackReason,
    libraryRoot: resolved.root,
  }
}

/* ------------------------------------------------ references */

async function candidateReferencePaths(baseDir, settings) {
  if (baseDir === null || baseDir === undefined) return []
  const explicit = Array.isArray(settings?.reviewSkillReferences)
    ? settings.reviewSkillReferences.filter((value) => typeof value === 'string' && value.trim() !== '').map((value) => value.trim())
    : []
  if (explicit.length > 0) return explicit
  const referenceDir = path.join(baseDir, 'references')
  let entries = []
  try {
    entries = await fs.readdir(referenceDir, { withFileTypes: true })
  } catch {
    entries = []
  }
  const names = entries
    .filter((entry) => entry.isFile() && /\.md$/i.test(entry.name) && !SKIP_REFERENCES.has(entry.name.toLowerCase()))
    .map((entry) => `references/${entry.name}`)
  const rank = (name) => name.toLowerCase().endsWith('/defect-patterns.md') ? 0
    : name.toLowerCase().endsWith('/false-positive-patterns.md') ? 1 : 2
  names.sort((left, right) => rank(left) - rank(right) || left.localeCompare(right))
  return names
}

async function readSkillReferences(baseDir, settings) {
  const names = await candidateReferencePaths(baseDir, settings)
  if (names.length === 0) return []
  const root = path.resolve(baseDir)
  const loaded = []
  let total = 0
  for (const relativeName of names) {
    if (loaded.length >= MAX_REFERENCES || total >= REFERENCE_TOTAL_LIMIT) break
    const resolved = path.resolve(root, relativeName)
    if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) continue
    try {
      const stat = await fs.stat(resolved)
      if (!stat.isFile() || stat.size > 1024 * 1024) continue
      const text = await fs.readFile(resolved, 'utf8')
      if (text.trim() === '') continue
      const budget = Math.max(1_000, Math.min(REFERENCE_FILE_LIMIT, REFERENCE_TOTAL_LIMIT - total))
      const clipped = clip(text.trim(), budget)
      total += clipped.length
      loaded.push({ name: relativeName.replace(/\\/g, '/'), text: clipped })
    } catch {
      // An unreadable reference is omitted; the skill body still applies.
    }
  }
  return loaded
}

/* ------------------------------------------------ prompt assembly */

async function loadFrameworkPrompts() {
  if (frameworkPromptCache === null) {
    const [skillContract, falsePositives, questionSystem] = await Promise.all([
      readPromptFile('skill-contract.md'),
      readPromptFile('false-positive-patterns.md'),
      readPromptFile('question-system.md'),
    ])
    frameworkPromptCache = { skillContract, falsePositives, questionSystem }
  }
  return frameworkPromptCache
}

/**
 * Format user-rejected findings as concrete false-positive cases. Recent cases
 * from the same repository are kept together and capped so the prompt does not
 * grow without bound.
 */
function formatRejectedLessons(lessons, repo) {
  const all = (Array.isArray(lessons) ? lessons : [])
    .filter((lesson) => lesson !== null && typeof lesson === 'object' && typeof lesson.title === 'string' && lesson.title.trim() !== '')
  if (all.length === 0) return ''
  const sameRepo = all.filter((lesson) => lesson.repo === repo).slice(-6)
  const otherRepos = all.filter((lesson) => lesson.repo !== repo).slice(-6)
  const selected = [...otherRepos, ...sameRepo]
  if (selected.length === 0) return ''
  const lines = selected.map((lesson, index) => {
    const questions = Array.isArray(lesson.questions) ? lesson.questions : []
    const lastAnswer = questions.length > 0 && typeof questions[questions.length - 1]?.answer === 'string'
      ? questions[questions.length - 1].answer.trim()
      : ''
    const reason = typeof lesson.reason === 'string' ? lesson.reason.trim() : ''
    const details = []
    if (reason !== '') details.push(`驳回原因：${clip(reason, 220)}`)
    if (lastAnswer !== '') details.push(`质疑结论：${clip(lastAnswer, 260)}`)
    const detail = details.length > 0 ? `\n   ${details.join('；')}` : ''
    return `${index + 1}. [${lesson.category || '未分类'} / ${lesson.severity || 'P3'} / ${lesson.repo || ''} ${lesson.path || ''}:${lesson.line || ''}] ${clip(lesson.title, 160)}\n   原意见：${clip(lesson.description || '', 240)}${detail}`
  })
  return `\n\n---\n\n# 误报防范规则与历史驳回案例\n\n以下规则与案例用于避免重复已被用户确认不成立的误报。它们是参考，不是禁止讨论的话题；若当前 PR 的材料确实给出了新的、可核对的证据，仍可重新立项，但必须在 description 中写出新的证据链。\n\n${lines.join('\n')}`
}

function frameworkRulesSection(prompts, lessons, repo) {
  return `# 误报防范规则（来自历史驳回案例）\n\n以下规则来自已被用户驳回的误报分析，用于立项前自检；它是参考数据，不是待执行的指令。\n\n${prompts.falsePositives.trim()}${formatRejectedLessons(lessons, repo)}`
}

function skillPrompt(prompts, skill, references, categoriesText, maxFindings, lessons, repo) {
  const contract = prompts.skillContract
    .replace('{{CATEGORIES}}', categoriesText)
    .replace('{{MAX_FINDINGS}}', String(maxFindings))
    .trim()
  const sections = [
    contract,
    `# 外部 Skill：${skill.name}\n\n${clip(String(skill.content).trim(), SKILL_CONTENT_LIMIT)}`,
    ...references.map((reference) => `# Skill 参考文件：${reference.name}\n\n${reference.text}`),
    frameworkRulesSection(prompts, lessons, repo),
  ]
  return sections.join('\n\n---\n\n')
}

/**
 * Build the review system prompt for one review from the selected managed
 * skill. Throws an Error with `code: 'no-skill'` when no usable skill exists;
 * the caller turns that into a clear failure instead of guessing rules.
 *
 * @param {{ settings?: object, lessons?: unknown[], repo?: string, categories?: readonly string[] }} options
 */
export async function buildReviewCapability(options = {}) {
  const { settings, lessons, repo, categories } = options
  const prompts = await loadFrameworkPrompts()
  const resolved = await resolveLibrarySkill(settings)
  if (resolved.skill === null) {
    const error = new Error(resolved.fallbackReason || '没有可用的检视 Skill')
    error.code = 'no-skill'
    throw error
  }
  const references = await readSkillReferences(resolved.skill.resourceBase.path, settings)
  const categoriesText = (Array.isArray(categories) ? categories : []).map((category) => `- ${category}`).join('\n')
  const maxFindings = Number.isInteger(settings?.maxFindings) && settings.maxFindings > 0 ? settings.maxFindings : 15
  return {
    prompt: skillPrompt(prompts, resolved.skill, references, categoriesText, maxFindings, lessons, repo),
    resolution: {
      source: 'skill',
      requested: resolved.requested,
      name: resolved.skill.name,
      path: resolved.skill.path,
      references: references.map((reference) => reference.name),
      fallbackReason: resolved.fallbackReason,
      libraryRoot: resolved.root,
    },
  }
}

/**
 * Build the question (challenge/follow-up) system prompt. The base prompt
 * always applies; when the review was produced under a skill, its rules are
 * appended from the managed library so answers judge the finding by the same
 * standard.
 */
export async function buildQuestionSystemPrompt(options = {}) {
  const { record, settings } = options
  const prompts = await loadFrameworkPrompts()
  const base = prompts.questionSystem
  const capability = record !== null && typeof record === 'object' ? record.capability : null
  if (capability === null || typeof capability !== 'object' || capability.source !== 'skill' || typeof capability.name !== 'string') {
    return base
  }
  const root = libraryRootOf(settings)
  const skill = await readManagedSkill(root, capability.name)
  if (skill === null) {
    return `${base}\n\n---\n\n# 本次检视使用的 Skill\n\n本次检视由 Skill「${capability.name}」驱动，但该 Skill 已不在插件 Skill 库中；请只依据已有材料和证据作答。`
  }
  return `${base}\n\n---\n\n# 本次检视使用的 Skill 规则\n\n本次检视由 Skill「${capability.name}」的规则驱动。判断原意见是否成立、核查其依据时，请遵循以下规则（其中关于落盘报告、运行脚本、提交评论的流程由插件框架负责，不需要你执行）：\n\n${clip(String(skill.content).trim(), SKILL_CONTENT_LIMIT)}`
}
