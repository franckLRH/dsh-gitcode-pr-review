/**
 * Small JSON state store for reviews and their per-head review context.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

function emptyState() {
  return { version: 1, reviews: {}, failures: [], preferences: {}, lessons: [], approvals: {} }
}

function normalizeState(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return emptyState()
  const reviews = value.reviews !== null && typeof value.reviews === 'object' && !Array.isArray(value.reviews)
    ? value.reviews
    : {}
  const failures = Array.isArray(value.failures) ? value.failures : []
  const preferences = value.preferences !== null && typeof value.preferences === 'object' && !Array.isArray(value.preferences)
    ? value.preferences
    : {}
  const lessons = Array.isArray(value.lessons) ? value.lessons : []
  const approvals = value.approvals !== null && typeof value.approvals === 'object' && !Array.isArray(value.approvals)
    ? value.approvals
    : {}
  return { version: 1, reviews, failures, preferences, lessons, approvals }
}

export function contextFileName(repo, number, headSha) {
  const slug = String(repo).replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '') || 'repo'
  const sha = String(headSha || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'unknown'
  return `${slug}-${number}-${sha}.txt`
}

export function createStore(options = {}) {
  const dir = options.dir
  if (typeof dir !== 'string' || dir === '') throw new Error('state directory is required')
  const stateFile = path.join(dir, 'state.json')
  const contextsDir = path.join(dir, 'contexts')
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  let state = null
  let loading = null
  let chain = Promise.resolve()

  async function load() {
    if (state !== null) return state
    if (loading !== null) return loading
    loading = (async () => {
      try {
        const text = await fs.readFile(stateFile, 'utf8')
        state = normalizeState(JSON.parse(text))
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          state = emptyState()
        } else {
          state = emptyState()
          try {
            const backup = `${stateFile}.corrupt-${Date.now()}`
            await fs.rename(stateFile, backup)
            warn(`review state was unreadable and moved aside: ${path.basename(backup)}`)
          } catch {
            warn('review state was unreadable; starting with an empty state')
          }
        }
      }
      return state
    })()
    try {
      return await loading
    } finally {
      loading = null
    }
  }

  async function save() {
    await fs.mkdir(dir, { recursive: true })
    const temporary = `${stateFile}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(temporary, JSON.stringify(state, null, 2), 'utf8')
    await fs.rename(temporary, stateFile)
  }

  async function read() {
    return load()
  }

  /**
   * Serialize one state change and its save. A callback that throws changes
   * nothing that is written; the caller receives the error.
   * @param {(current: { version: number, reviews: Record<string, unknown> }) => unknown | Promise<unknown>} change
   */
  function mutate(change) {
    const run = chain.then(async () => {
      const current = await load()
      const result = await change(current)
      await save()
      return result
    })
    chain = run.catch(() => {})
    return run
  }

  async function writeContext(fileName, text) {
    if (!/^[A-Za-z0-9_.-]+$/.test(fileName)) throw new Error('invalid context file name')
    await fs.mkdir(contextsDir, { recursive: true })
    const target = path.join(contextsDir, fileName)
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(temporary, text, 'utf8')
    await fs.rename(temporary, target)
    return target
  }

  async function readContext(fileName) {
    if (!/^[A-Za-z0-9_.-]+$/.test(fileName)) throw new Error('invalid context file name')
    return fs.readFile(path.join(contextsDir, fileName), 'utf8')
  }

  return { read, mutate, writeContext, readContext, contextsDir, stateFile }
}
