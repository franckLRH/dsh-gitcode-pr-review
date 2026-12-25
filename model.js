/**
 * Model selection and one streaming call over the Harness `llm` service.
 *
 * The call adapts to what the exact model route can take: an output cap is
 * only sent when the plugin configures one, and a reasoning effort the model
 * does not support is dropped before the first request instead of failing it.
 */

export class ModelError extends Error {
  constructor(message, code = 'model', detail = null) {
    super(message)
    this.name = 'ModelError'
    this.code = code
    this.detail = detail
  }
}

const CAPABILITY_TTL_MS = 60_000
const capabilityCache = new Map()

const CONTEXT_LENGTH_RE = /context length|maximum context|context_length|context window|too many tokens|reduce the length|prompt is too long|input (?:is )?too long|exceeds the maximum|token limit/i

/**
 * Whether a model failure means the request did not fit the model's context.
 * @param {unknown} error
 */
export function isContextLengthError(error) {
  const text = `${error?.detail || ''} ${error?.message || ''}`
  return CONTEXT_LENGTH_RE.test(text)
}

/**
 * Explicit plugin config wins; otherwise use the user's current default model.
 */
export function resolveSelection(ctx, settings) {
  if (typeof settings.provider === 'string' && settings.provider !== '' &&
      typeof settings.model === 'string' && settings.model !== '') {
    return {
      provider: settings.provider,
      model: settings.model,
      reasoningEffort: settings.reasoningEffort || undefined,
      source: settings.modelSource === 'preference' ? 'preference' : 'plugin',
    }
  }
  let service
  try {
    service = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
  } catch {
    service = undefined
  }
  if (service !== undefined && service !== null && typeof service.currentSelection === 'function') {
    const selection = service.currentSelection()
    if (selection !== null && selection !== undefined && selection.provider && selection.model) {
      return {
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: settings.reasoningEffort || selection.reasoningEffort || undefined,
        source: 'default',
      }
    }
  }
  throw new ModelError('没有可用模型：请在 DSH 选择一个默认模型，或在插件配置中设置 provider 与 model。', 'no-model')
}

/**
 * What the exact route reports about itself, or null when it cannot be read.
 * @returns {Promise<{ name: string, contextWindow: number | null, defaultMaxTokens: number | null, efforts: string[] | null, defaultEffort: string | null } | null>}
 */
export async function resolveCapabilities(ctx, selection, signal) {
  const key = `${selection.provider}\u0000${selection.model}`
  const cached = capabilityCache.get(key)
  if (cached !== undefined && Date.now() - cached.at < CAPABILITY_TTL_MS) return cached.value
  let value = null
  try {
    const info = await ctx.llm.resolveModelInfo(selection.provider, selection.model, signal)
    value = {
      name: typeof info?.name === 'string' ? info.name : '',
      contextWindow: Number.isFinite(info?.context?.contextWindow) ? info.context.contextWindow : null,
      defaultMaxTokens: Number.isFinite(info?.defaultMaxTokens) ? info.defaultMaxTokens : null,
      efforts: Array.isArray(info?.reasoning?.efforts)
        ? info.reasoning.efforts.map((item) => item?.id).filter((id) => typeof id === 'string')
        : null,
      defaultEffort: typeof info?.reasoning?.defaultEffort === 'string' ? info.reasoning.defaultEffort : null,
    }
  } catch {
    value = null
  }
  capabilityCache.set(key, { at: Date.now(), value })
  return value
}

/** The effort to send, or null when the model cannot take the requested one. */
function pickEffort(settings, selection, capabilities) {
  const configured = typeof settings.reasoningEffort === 'string' && settings.reasoningEffort !== ''
    ? settings.reasoningEffort
    : null
  const requested = configured ??
    (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== '' ? selection.reasoningEffort : null)
  if (requested === null || capabilities === null) return requested
  // A model without reasoning metadata accepts only `off`, which the adapter
  // treats as omitting the option.
  const supported = capabilities.efforts === null ? ['off'] : capabilities.efforts
  return supported.includes(requested) ? requested : null
}

/** The output cap to send, or null to let the model use its own default. */
function pickMaxTokens(settings, request, capabilities) {
  const requested = Number.isInteger(request.maxTokens) && request.maxTokens > 0
    ? request.maxTokens
    : Number.isInteger(settings.maxTokens) && settings.maxTokens > 0
      ? settings.maxTokens
      : null
  if (requested === null) return null
  const limit = capabilities === null ? null : capabilities.defaultMaxTokens
  return limit !== null && limit > 0 ? Math.min(requested, limit) : requested
}

/**
 * Stream one model call and return its text.
 * @param {object} ctx
 * @param {object} settings
 * @param {{ system?: string, messages: Array<unknown>, maxTokens?: number, timeoutMs?: number, signal?: AbortSignal, temperature?: number }} request
 * @returns {Promise<{ text: string, finishKind: string, model: { provider: string, model: string, source: string, effort: string | null, maxTokens: number | null, contextWindow: number | null } }>}
 */
export async function callModel(ctx, settings, request) {
  const selection = resolveSelection(ctx, settings)
  const capabilities = await resolveCapabilities(ctx, selection, request.signal)
  const effort = pickEffort(settings, selection, capabilities)
  const maxTokens = pickMaxTokens(settings, request, capabilities)
  const externalSignal = request.signal || null
  const timeoutMs = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
    ? request.timeoutMs
    : (settings.reviewTimeoutMs || 300_000)
  const model = {
    provider: selection.provider,
    model: selection.model,
    source: selection.source,
    effort: effort ?? null,
    maxTokens,
    contextWindow: capabilities === null ? null : capabilities.contextWindow,
  }

  const run = async (effortValue) => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const onAbort = () => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else externalSignal.addEventListener('abort', onAbort, { once: true })
    }
    let text = ''
    let finishKind = 'stop'
    try {
      const options = {
        provider: selection.provider,
        model: selection.model,
        messages: request.messages,
        signal: controller.signal,
        temperature: request.temperature ?? 0.1,
        ...(maxTokens === null ? {} : { maxTokens }),
        ...(request.system === undefined ? {} : { system: request.system }),
        ...(effortValue === null || effortValue === undefined || effortValue === '' ? {} : { reasoningEffort: effortValue }),
      }
      for await (const chunk of ctx.llm.stream(options)) {
        if (chunk === null || chunk === undefined) continue
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
        } else if (chunk.type === 'finish') {
          const kind = chunk.reason?.kind
          if (kind === 'error' || kind === 'aborted') {
            const failure = chunk.reason?.failure
            const raw = String(failure?.message || failure?.code || kind)
            if (/idle timeout/i.test(raw)) {
              throw new ModelError('模型长时间没有返回内容（上游流空闲超时）。可稍后重试，或在 profile 的 llm-pi-ai 行调大 streamIdleTimeoutMs。', 'timeout', raw)
            }
            throw new ModelError(`模型请求失败：${raw}`, kind === 'aborted' ? 'aborted' : 'model', raw)
          }
          if (kind === 'max-tokens') finishKind = 'max-tokens'
        }
      }
      if (externalSignal?.aborted) throw new ModelError('模型请求已取消。', 'aborted')
      if (timedOut) throw new ModelError('模型请求超时。', 'timeout')
    } catch (error) {
      if (externalSignal?.aborted) throw new ModelError('模型请求已取消。', 'aborted')
      if (timedOut) throw new ModelError('模型请求超时。', 'timeout')
      if (error instanceof ModelError) throw error
      const raw = error?.message || String(error)
      throw new ModelError(raw, 'model', raw)
    } finally {
      clearTimeout(timer)
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort)
    }
    if (text.trim() === '') {
      throw new ModelError(finishKind === 'max-tokens'
        ? '模型把输出预算全部用于推理，未产出正文；请提高 maxTokens 或降低 reasoning effort。'
        : '模型返回空内容。', 'empty')
    }
    return { text, finishKind, model }
  }

  try {
    return await run(effort)
  } catch (error) {
    if (externalSignal?.aborted) throw error
    if (effort === null || !/UNSUPPORTED_REASONING_EFFORT|reasoning effort|reasoningEffort/i.test(error?.message || '')) {
      throw error
    }
    // A model that rejects the configured effort must not fail the whole review.
    model.effort = null
    return await run(null)
  }
}
