import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import test from 'node:test'
import { buildProjectContext, extractProjectTerms, resolveLocalRepo } from '../project-context.js'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gcr-project-context-'))
const repoDir = path.join(root, 'demo')

function git(args) {
  return execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim()
}

async function write(filePath, text) {
  const target = path.join(repoDir, filePath)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, text, 'utf8')
}

await fs.mkdir(repoDir, { recursive: true })
git(['init', '-q'])
git(['config', 'user.email', 'test@example.com'])
git(['config', 'user.name', 'test'])
await write('README.md', '# Demo\n\n[![License](LICENSE)]\n')
await write('docs/guide.md', '# Guide\n\nUse the tool.\n')
await write('.gitcode/PULL_REQUEST_TEMPLATE.md', '# Template\n')
await write('training/embedding.py', 'import os\n# Copyright (c) 2026 Example\n\nsize = int(os.getenv("EMBCACHE_SIZE_ON_DEVICE_MEM", "17179869184"))\n')
await write('training/embedding_bag.py', 'import os\n\nsize = int(os.getenv("EMBCACHE_SIZE_ON_DEVICE_MEM", "17179869184"))\n')
await write('.pre-commit-config.yaml', 'minimum_pre_commit_version: 4.0.0\nexclude: ^LICENSES/\n')
await write('reports/summary.md', '# Summary\n\nEMBCACHE_SIZE_ON_DEVICE_MEM=16GB\n')
await write('training/new_module.py', 'def helper():\n    return 1\n')
git(['add', '.'])
git(['commit', '-q', '-m', 'initial'])
const headSha = git(['rev-parse', 'HEAD'])

const pull = {
  title: '优化 DCNv2 缓存',
  body: '使用 `EMBCACHE_SIZE_ON_DEVICE_MEM=16GB`，参照 `dlrm_npu.patch`。',
  state: 'open',
}
const files = [
  {
    path: 'reports/summary.md',
    deleted: false,
    annotated: '+ [L1] # Summary\n+ [L3] EMBCACHE_SIZE_ON_DEVICE_MEM=16GB\n+ [L4] 参考 docs/guide.md',
  },
  {
    path: 'training/new_module.py',
    deleted: false,
    annotated: '+ [L1] def helper():\n+ [L2]     return 1',
  },
]
const settings = {
  localRepoRoots: [root],
  localRepos: {},
  maxProjectContextChars: 18_000,
  projectSearchTerms: 6,
}

test('project context reads conventions, config and symbol matches from the local clone', async () => {
  const result = await buildProjectContext({
    client: null,
    settings,
    owner: 'Ascend',
    name: 'demo',
    pull,
    files,
    headSha,
  })
  assert.equal(result.source, 'local')
  assert.equal(result.available, true)
  assert.match(result.text, /来源：本地 git clone/)
  assert.match(result.text, /同项目同类文件头部约定/)
  assert.match(result.text, /\.md：仓库其他同扩展名文件 3 个；前 12 行含版权\/许可头.*0 个/)
  assert.match(result.text, /\.py：仓库其他同扩展名文件 2 个；前 12 行含版权\/许可头.*1 个/)
  assert.match(result.text, /根目录许可文件：未发现|根目录许可文件：LICENSE/) // no LICENSE committed here
  assert.match(result.text, /\.pre-commit-config\.yaml/)
  assert.match(result.text, /training\/embedding\.py:\d+`：.*int\(os\.getenv\("EMBCACHE_SIZE_ON_DEVICE_MEM", "17179869184"\)\)/)
  assert.match(result.text, /`EMBCACHE_SIZE_ON_DEVICE_MEM`/)
  assert.match(result.text, /变更文件同目录的其他文件/)
  // The changed file itself must not be echoed as a "warehouse other file" match.
  const keywordSection = result.text.slice(result.text.indexOf('### 关键词在仓库其他文件中的出现'))
  assert.equal(keywordSection.includes('reports/summary.md:'), false, 'changed file is excluded from keyword matches')
})

test('extractProjectTerms picks env vars, file references and code identifiers', () => {
  const terms = extractProjectTerms({ title: pull.title, body: pull.body, files, limit: 10 })
  assert.ok(terms.includes('EMBCACHE_SIZE_ON_DEVICE_MEM'))
  assert.ok(terms.includes('dlrm_npu.patch'))
  assert.ok(terms.includes('docs/guide.md'))
})

test('resolveLocalRepo finds <root>/<name> or <root>/<name>-clone and honours explicit mapping', async () => {
  const found = await resolveLocalRepo('Ascend/demo', settings)
  assert.equal(found.dir, repoDir)
  const explicit = await resolveLocalRepo('Ascend/other', { localRepoRoots: [], localRepos: { 'Ascend/other': repoDir } })
  assert.equal(explicit.dir, repoDir)
  const missing = await resolveLocalRepo('Ascend/missing', { localRepoRoots: [root], localRepos: {} })
  assert.equal(missing.dir, null)
})

test('project context falls back to the API and states its limits when no local clone is available', async () => {
  const guide = '# Guide\n\nUse the tool.\n'
  const client = {
    async listDirectory(owner, repo, dir) {
      if (dir === 'docs') return [{ path: 'docs/guide.md', type: 'file' }]
      if (dir === 'reports') return [{ path: 'reports/summary.md', type: 'file' }]
      return []
    },
    async getContents(owner, repo, filePath) {
      if (filePath === 'docs/guide.md') return guide
      return null
    },
  }
  const result = await buildProjectContext({
    client,
    settings: { ...settings, localRepoRoots: [] },
    owner: 'Ascend',
    name: 'demo',
    pull: { title: pull.title, body: '参考 docs/guide.md' },
    files: [{ path: 'reports/summary.md', deleted: false, annotated: '+ [L1] # Summary\n+ [L2] EMBCACHE_SIZE_ON_DEVICE_MEM' }],
    headSha,
  })
  assert.equal(result.source, 'api')
  assert.match(result.text, /API 回退/)
  assert.match(result.text, /未找到可用的本地 git clone/)
  assert.match(result.text, /docs\/guide\.md/)
  assert.match(result.text, /PR 中显式引用的仓库文件/)
  assert.match(result.text, /# Guide/)
})

test.after(async () => {
  await fs.rm(root, { recursive: true, force: true })
})
