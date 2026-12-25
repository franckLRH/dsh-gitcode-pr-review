/**
 * GitCode credential lookup.
 *
 * Order: the plugin's process environment, an explicit token file, then a login
 * shell probe (so a DSH started from the Dock still sees `export GITCODE_TOKEN`
 * in ~/.zshrc). Tokens are never logged, saved or returned to the browser.
 */

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MARKER = '__gcr_token__'
const STANDARD_VARIABLES = ['GC_TOKEN', 'GITCODE_TOKEN', 'ATOMGIT_TOKEN']
const LOOKUP_TIMEOUT_MS = 8000

function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2))
  return value
}

function runProbe(argv) {
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), {
      timeout: LOOKUP_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
      env: process.env,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(error)
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

function parseProbe(stdout, variables, windows) {
  const found = []
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const fields = line.split('\t')
    const at = fields.indexOf(MARKER)
    if (at === -1) continue
    let rest = fields.slice(at + 1)
    let where = 'shell'
    if (windows) {
      where = (rest.shift() || '').toLowerCase()
      if (where !== 'user' && where !== 'machine') continue
    }
    if (rest.length < variables.length) continue
    for (let index = 0; index < variables.length; index += 1) {
      const token = (rest[index] || '').trim()
      if (token !== '') found.push({ token, source: `${where}:${variables[index]}`, where })
    }
  }
  return found
}

function posixProbe(variables) {
  const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  const name = path.basename(shell)
  const interactive = name === 'zsh' || name === 'bash'
  const format = `${MARKER}${'\\t%s'.repeat(variables.length)}\\n`
  const args = variables.map((variable) => `"\${${variable}-}"`).join(' ')
  const script = `${interactive ? 'builtin ' : ''}printf '${format}' ${args}`
  return [shell, ...(interactive ? ['+m', '-lic'] : ['-lc']), script]
}

function windowsProbe(variables) {
  const names = variables.map((variable) => `'${variable}'`).join(',')
  const script = [
    `$names=${names};`,
    `foreach($scope in 'User','Machine'){`,
    `$values=@($names | ForEach-Object { [string][Environment]::GetEnvironmentVariable($_, $scope) });`,
    `[Console]::Out.WriteLine((@('${MARKER}',$scope) + $values) -join [char]9)`,
    `}`,
  ].join(' ')
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script]
}

/**
 * @param {{ tokenEnv?: string, tokenFile?: string }} options
 */
export function createTokenProvider(options = {}) {
  const tokenEnv = typeof options.tokenEnv === 'string' && options.tokenEnv.trim() !== ''
    ? options.tokenEnv.trim()
    : 'GITCODE_TOKEN'
  const tokenFile = typeof options.tokenFile === 'string' ? options.tokenFile.trim() : ''
  const variables = [...new Set([tokenEnv, ...STANDARD_VARIABLES])]
  let cache = null
  let inflight = null

  function fromProcessEnv() {
    for (const variable of variables) {
      const value = process.env[variable]
      if (typeof value === 'string' && value.trim() !== '') {
        return { token: value.trim(), source: `env:${variable}` }
      }
    }
    return null
  }

  async function fromFile() {
    if (tokenFile === '') return null
    try {
      const text = await fs.readFile(expandHome(tokenFile), 'utf8')
      const token = text.trim()
      return token === '' ? null : { token, source: 'token-file' }
    } catch {
      return null
    }
  }

  async function fromLoginShell() {
    const argv = process.platform === 'win32' ? windowsProbe(variables) : posixProbe(variables)
    try {
      const { stdout } = await runProbe(argv)
      const found = parseProbe(stdout, variables, process.platform === 'win32')
      return found.length > 0 ? found[0] : null
    } catch {
      // A probe that times out or fails must not expose its output or block the plugin.
      return null
    }
  }

  async function lookup() {
    const env = fromProcessEnv()
    if (env !== null) return env
    const file = await fromFile()
    if (file !== null) return file
    return fromLoginShell()
  }

  /**
   * Resolve a token. A missing token is re-checked after 30 seconds; a found
   * token stays cached for this process.
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<{ token: string, source: string } | null>}
   */
  async function resolve(options = {}) {
    const now = Date.now()
    if (cache !== null) {
      if (cache.token !== null) return { token: cache.token, source: cache.source }
      if (options.force !== true && cache.expiresAt > now) return null
    }
    if (inflight !== null) return inflight
    inflight = (async () => {
      try {
        const found = await lookup()
        cache = found === null
          ? { token: null, source: null, expiresAt: Date.now() + 30_000 }
          : { token: found.token, source: found.source, expiresAt: Infinity }
        return found
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  /** Drop the cached token so the next resolve re-reads every layer. */
  function forget() {
    cache = null
  }

  return { resolve, forget }
}
