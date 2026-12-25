import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import test from 'node:test'
import {
  buildQuestionSystemPrompt,
  buildReviewCapability,
  importSkillFolders,
  inspectReviewCapability,
  libraryRootOf,
  listLibrarySkills,
  parseSkillText,
  removeLibrarySkill,
} from '../capability.js'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gcr-capability-'))
const stateDir = path.join(root, 'state')
const settings = { stateDir }
const libraryRoot = path.join(stateDir, 'skills')

async function writeFile(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text, 'utf8')
}

// --- a single skill folder with references, a script, and things that must not be copied
const singleSource = path.join(root, 'fixture-single', 'review-skill')
await writeFile(
  path.join(singleSource, 'SKILL.md'),
  '---\nname: review-skill\ndescription: >-\n  Review skill for tests\n  with a folded description\n---\n\n# Skill 规则\n\nSKILL_RULES_MARKER：先证明可达再立项。\n',
)
await writeFile(path.join(singleSource, 'references', 'defect-patterns.md'), '# 缺陷库\n\nSKILL_DEFECT_MARKER_X\n')
await writeFile(path.join(singleSource, 'references', 'notes.md'), '# 备注\n\nSKILL_NOTES_MARKER_X\n')
await writeFile(path.join(singleSource, 'references', 'workflow.md'), '# 流程\n\nSKILL_WORKFLOW_MARKER_X\n')
await writeFile(path.join(singleSource, 'scripts', 'post_diff_comment.py'), 'print("never executed")\n')
await writeFile(path.join(singleSource, '.git', 'config'), '[core]\n')
await writeFile(path.join(root, 'secret.md'), 'SECRET_OUTSIDE_SKILL\n')

// --- a parent folder with two skill children and some non-skill entries
const parentSource = path.join(root, 'fixture-parent')
await writeFile(
  path.join(parentSource, 'alpha-skill', 'SKILL.md'),
  '---\nname: alpha-skill\ndescription: Alpha skill\n---\n\n# Alpha rules\n\nALPHA_MARKER\n',
)
await writeFile(
  path.join(parentSource, 'beta-skill', 'SKILL.md'),
  '---\nname: beta-skill\ndescription: Beta skill\n---\n\n# Beta rules\n\nBETA_MARKER\n',
)
await writeFile(path.join(parentSource, 'not-a-skill', 'README.md'), 'no SKILL.md here\n')
await writeFile(path.join(parentSource, '.hidden', 'SKILL.md'), '---\nname: hidden-skill\ndescription: Hidden\n---\n\nHIDDEN_MARKER\n')

// --- invalid skill folders
const invalidSource = path.join(root, 'fixture-invalid')
await writeFile(path.join(invalidSource, 'bad-skill', 'SKILL.md'), '---\nname: bad-skill\ndescription: Missing body\n---\n')
const noSkillSource = path.join(root, 'fixture-noskill')
await writeFile(path.join(noSkillSource, 'README.md'), 'nothing to import\n')

const categories = ['测试', '文档 / 注释']

test('parseSkillText handles inline, folded and block frontmatter', () => {
  assert.deepEqual(parseSkillText('---\nname: demo\ndescription: >-\n  first\n  second\n---\n\nbody'), {
    name: 'demo', description: 'first second', content: 'body',
  })
  assert.deepEqual(parseSkillText('---\nname: demo\ndescription: |\n  line one\n  line two\n---\n\nbody'), {
    name: 'demo', description: 'line one\nline two', content: 'body',
  })
  assert.deepEqual(parseSkillText('---\nname: "quoted-name"\ndescription: d\n---\nbody'), {
    name: 'quoted-name', description: 'd', content: 'body',
  })
  assert.equal(parseSkillText('no frontmatter'), null)
  assert.equal(parseSkillText('---\nname: Bad_Name\ndescription: x\n---\nbody'), null)
  assert.equal(parseSkillText('---\nname: demo\ndescription: x\n---\n'), null)
})

test('the skill library starts empty and requires a skill before reviewing', async () => {
  assert.equal(libraryRootOf(settings), libraryRoot)
  const empty = await listLibrarySkills(settings)
  assert.equal(empty.root, libraryRoot)
  assert.deepEqual(empty.items, [])
  const inspected = await inspectReviewCapability({ settings })
  assert.equal(inspected.source, 'none')
  assert.equal(inspected.name, null)
  assert.match(inspected.fallbackReason, /插件 Skill 库为空/)
  await assert.rejects(
    () => buildReviewCapability({ settings, lessons: [], repo: 'Ascend/ops-rec', categories }),
    (error) => error.code === 'no-skill' && /Skill 库为空/.test(error.message),
  )
})

test('choosing a folder copies the whole skill into the plugin library', async () => {
  const result = await importSkillFolders({ settings, sourcePath: singleSource })
  assert.equal(result.libraryRoot, libraryRoot)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.imported, [{ name: 'review-skill', description: 'Review skill for tests with a folded description', replaced: false }])

  // Copied into the plugin-owned directory; reference files and scripts are kept.
  const installed = path.join(libraryRoot, 'review-skill')
  assert.equal(await fs.readFile(path.join(installed, 'SKILL.md'), 'utf8').then((text) => text.includes('SKILL_RULES_MARKER')), true)
  assert.equal(await fs.readFile(path.join(installed, 'references', 'defect-patterns.md'), 'utf8').then((text) => text.includes('SKILL_DEFECT_MARKER_X')), true)
  assert.equal(await fs.readFile(path.join(installed, 'scripts', 'post_diff_comment.py'), 'utf8').then((text) => text.includes('never executed')), true)
  // .git is not copied.
  await assert.rejects(() => fs.stat(path.join(installed, '.git')), /ENOENT/)

  const library = await listLibrarySkills(settings)
  assert.equal(library.error, null)
  assert.deepEqual(library.items.map((item) => item.name), ['review-skill'])
  assert.equal(library.items[0].description, 'Review skill for tests with a folded description')
  assert.equal(library.items[0].path, path.join(installed, 'SKILL.md'))
})

test('a parent folder imports several skills; invalid children are reported, not fatal', async () => {
  const result = await importSkillFolders({ settings, sourcePath: parentSource })
  assert.deepEqual(result.imported.map((item) => item.name), ['alpha-skill', 'beta-skill'])
  assert.deepEqual(result.errors, [])
  const names = (await listLibrarySkills(settings)).items.map((item) => item.name)
  assert.deepEqual(names, ['alpha-skill', 'beta-skill', 'review-skill'], 'only SKILL.md folders are imported, sorted by name')
  assert.equal(names.includes('hidden-skill'), false)

  // Importing the same folder again replaces the existing skill and says so.
  const again = await importSkillFolders({ settings, sourcePath: path.join(parentSource, 'alpha-skill') })
  assert.deepEqual(again.imported, [{ name: 'alpha-skill', description: 'Alpha skill', replaced: true }])

  // A folder without any SKILL.md is rejected with a clear message.
  await assert.rejects(() => importSkillFolders({ settings, sourcePath: noSkillSource }), /没有 SKILL\.md/)
  // A folder whose SKILL.md is invalid is reported; nothing is imported.
  const invalid = await importSkillFolders({ settings, sourcePath: invalidSource })
  assert.equal(invalid.imported.length, 0)
  assert.match(invalid.errors[0], /缺少合法的 name\/description 或正文/)
  // Importing from inside the library itself is refused.
  const inside = await importSkillFolders({ settings, sourcePath: path.join(libraryRoot, 'review-skill') })
  assert.deepEqual(inside.imported, [])
  assert.match(inside.errors[0], /已经在插件 Skill 库内/)
})

test('removing a skill deletes only that folder and rejects traversal names', async () => {
  const removed = await removeLibrarySkill({ settings, name: 'beta-skill' })
  assert.deepEqual(removed, { removed: true, name: 'beta-skill' })
  assert.equal((await listLibrarySkills(settings)).items.some((item) => item.name === 'beta-skill'), false)
  assert.deepEqual(await removeLibrarySkill({ settings, name: 'beta-skill' }), { removed: false, name: 'beta-skill' })
  await assert.rejects(() => removeLibrarySkill({ settings, name: '../review-skill' }), /Skill 名称无效/)
  assert.equal((await listLibrarySkills(settings)).items.some((item) => item.name === 'review-skill'), true)
})

test('a review is driven by the selected skill, its references and the framework rules', async () => {
  // No page preference/config: the first library skill is used.
  const auto = await inspectReviewCapability({ settings })
  assert.equal(auto.source, 'skill')
  assert.equal(auto.name, 'alpha-skill')
  assert.equal(auto.fallbackReason, null)
  assert.equal(auto.libraryRoot, libraryRoot)

  // Page preference wins over the plugin config default.
  const preferred = await inspectReviewCapability({
    settings: { ...settings, reviewSkill: 'alpha-skill', reviewSkillPreference: 'review-skill' },
  })
  assert.equal(preferred.source, 'skill')
  assert.equal(preferred.name, 'review-skill')
  assert.equal(preferred.requested, 'review-skill')
  assert.equal(preferred.path, path.join(libraryRoot, 'review-skill', 'SKILL.md'))
  assert.deepEqual(preferred.references, ['references/defect-patterns.md', 'references/notes.md'])

  const lessons = [{
    repo: 'Ascend/ops-rec', number: 9, title: '旧误报标题', category: '测试', severity: 'P3',
    path: 'a.py', line: 3, description: '旧误报描述', reason: '触发路径不成立', questions: [],
  }]
  const built = await buildReviewCapability({
    settings: { ...settings, reviewSkillPreference: 'review-skill', maxFindings: 5 },
    lessons,
    repo: 'Ascend/ops-rec',
    categories,
  })
  const { prompt, resolution } = built
  assert.equal(resolution.source, 'skill')
  assert.equal(resolution.requested, 'review-skill')
  assert.equal(resolution.name, 'review-skill')
  assert.equal(resolution.fallbackReason, null)
  assert.deepEqual(resolution.references, ['references/defect-patterns.md', 'references/notes.md'])
  assert.match(prompt, /PR 检视插件工作契约/)
  assert.match(prompt, /SKILL_RULES_MARKER/)
  assert.match(prompt, /SKILL_DEFECT_MARKER_X/)
  assert.match(prompt, /SKILL_NOTES_MARKER_X/)
  assert.equal(prompt.includes('SKILL_WORKFLOW_MARKER_X'), false, 'workflow.md is not loaded as a review reference')
  assert.equal(prompt.includes('ALPHA_MARKER'), false)
  assert.equal(prompt.includes('你是 Ascend 仓库的资深代码检视员'), false, 'the plugin no longer embeds a built-in review prompt')
  assert.match(prompt, /误报防范规则/)
  assert.match(prompt, /旧误报标题/)
  assert.match(prompt, /最多 5 条 findings/)
  assert.match(prompt, /- 测试\n- 文档 \/ 注释/)
})

test('a missing selected skill falls back to an available library skill and reports why', async () => {
  const inspected = await inspectReviewCapability({
    settings: { ...settings, reviewSkill: 'missing-skill' },
  })
  assert.equal(inspected.source, 'skill')
  assert.equal(inspected.requested, 'missing-skill')
  assert.equal(inspected.name, 'alpha-skill')
  assert.match(inspected.fallbackReason, /未找到 Skill「missing-skill」，已改用「alpha-skill」/)

  const built = await buildReviewCapability({
    settings: { ...settings, reviewSkill: 'missing-skill' },
    lessons: [],
    repo: 'Ascend/ops-rec',
    categories,
  })
  assert.equal(built.resolution.name, 'alpha-skill')
  assert.equal(built.resolution.requested, 'missing-skill')
  assert.match(built.resolution.fallbackReason, /已改用「alpha-skill」/)
  assert.match(built.prompt, /ALPHA_MARKER/)
})

test('explicit references override auto-discovery and cannot escape the skill directory', async () => {
  const explicit = await buildReviewCapability({
    settings: { ...settings, reviewSkillPreference: 'review-skill', reviewSkillReferences: ['references/notes.md', '../secret.md'], maxFindings: 5 },
    lessons: [],
    repo: 'Ascend/ops-rec',
    categories,
  })
  assert.deepEqual(explicit.resolution.references, ['references/notes.md'])
  assert.match(explicit.prompt, /SKILL_NOTES_MARKER_X/)
  assert.equal(explicit.prompt.includes('SKILL_DEFECT_MARKER_X'), false)
  assert.equal(explicit.prompt.includes('SECRET_OUTSIDE_SKILL'), false)
})

test('question prompts follow the skill recorded on the review', async () => {
  const reviewSettings = { ...settings, reviewSkillPreference: 'review-skill' }
  const skillQuestion = await buildQuestionSystemPrompt({
    settings: reviewSettings,
    record: { capability: { source: 'skill', name: 'review-skill' } },
  })
  assert.match(skillQuestion, /你是代码检视助手/)
  assert.match(skillQuestion, /SKILL_RULES_MARKER/)
  assert.equal(skillQuestion.includes('SKILL_DEFECT_MARKER_X'), false, 'references are not repeated in question prompts')

  const legacy = await buildQuestionSystemPrompt({
    settings: reviewSettings,
    record: { capability: { source: 'builtin' } },
  })
  assert.match(legacy, /你是代码检视助手/)
  assert.equal(legacy.includes('SKILL_RULES_MARKER'), false)

  const missing = await buildQuestionSystemPrompt({
    settings: reviewSettings,
    record: { capability: { source: 'skill', name: 'gone-skill' } },
  })
  assert.match(missing, /已不在插件 Skill 库中/)
  assert.equal(missing.includes('SKILL_RULES_MARKER'), false)
})

test.after(async () => {
  await fs.rm(root, { recursive: true, force: true })
})
