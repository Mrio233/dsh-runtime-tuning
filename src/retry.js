/**
 * Universal model-request retry policy for dsh-runtime-tuning.
 *
 * Two paths cover every model request in the Host:
 *  - agent-loop requests (main sessions, subagents, agent-team members) retry
 *    through the `agent/request-finish` waterfall, so each failed attempt stays
 *    isolated by the agent loop;
 *  - direct requests (compaction summaries, session titles, auto review,
 *    timeline reports) retry inside the `llm/stream` waterfall, buffering one
 *    attempt until success/failure so partial output never leaks into a retry.
 *
 * Retry decisions are made ONLY from structured outcomes: a thrown adapter
 * error, a terminal `finish` chunk with kind `error`/`aborted`, or a stream
 * that ends without a terminal finish. Normal response text/reasoning/tool
 * content is never inspected, so error words inside a model's reply cannot
 * trigger a retry.
 */

import { randomUUID } from 'node:crypto'

export const DEFAULT_DELAY_MS = 5000
export const DEFAULT_MAX_RETRIES = 1000

export const COMPACTION_INSTRUCTION_MARKER = 'You are performing a CONTEXT CHECKPOINT COMPACTION.'
const RETENTION_MARKER = 'ADDITIONAL CHECKPOINT RETENTION REQUIREMENTS'

/**
 * Failures owned by another recovery protocol or by local configuration, not
 * generic transient retry. Context overflow and image-budget exhaustion are
 * handled by dsh-compaction-basic / dsh-compaction-image-offload first; when
 * those decline, retrying the unchanged request cannot succeed. NO_ADAPTER is
 * a missing route registration, not a provider request failure.
 */
const RECOVERY_OWNED_CODES = new Set(['CONTEXT_WINDOW_EXCEEDED', 'IMAGE_OFFLOAD_REQUIRED', 'NO_ADAPTER'])

/** Requirements added to the shipped compaction instruction (read-only prompt suffix). */
export const COMPACTION_RETENTION_REQUIREMENTS = [
  'ADDITIONAL CHECKPOINT RETENTION REQUIREMENTS (mandatory for this handoff):',
  '- Current task goal, explicit user requirements, constraints, and preferences: preserve them precisely; never weaken, narrow, or omit them.',
  '- Key decisions and the reasons behind them.',
  '- Important tool-call results and verified facts (paths, commands, outputs, error messages, identifiers, versions, counts), kept concise; drop obsolete raw dumps.',
  '- Completed work and verified outcomes, clearly separated from unfinished work.',
  '- Execution progress: what was attempted, what succeeded or failed, and the exact next steps.',
  '- Recent conversation continuity: the most recent turns are retained verbatim after this summary, so avoid duplicating them while keeping the handoff coherent.',
  '- Merge facts from any earlier <compacted-summary> block that remain true and drop stale details.',
  'Output only the checkpoint text; do not call any tool.',
].join('\n')

/** Validate plugin configuration and apply safe defaults. */
export function normalizeConfig(raw) {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error('runtime-tuning: config must be an object')
  }
  const input = raw ?? {}
  const allowed = new Set(['enabled', 'delayMs', 'maxRetries', 'enhanceCompactionPrompt', 'summaryReasoning'])
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error(`runtime-tuning: unknown config key "${key}"`)
  }
  const enabled = input.enabled ?? true
  if (typeof enabled !== 'boolean') throw new Error('runtime-tuning: enabled must be a boolean')
  const delayMs = input.delayMs ?? DEFAULT_DELAY_MS
  if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) {
    throw new Error('runtime-tuning: delayMs must be a non-negative finite number')
  }
  const maxRetries = input.maxRetries ?? DEFAULT_MAX_RETRIES
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new Error('runtime-tuning: maxRetries must be a non-negative safe integer')
  }
  const enhanceCompactionPrompt = input.enhanceCompactionPrompt ?? true
  if (typeof enhanceCompactionPrompt !== 'boolean') {
    throw new Error('runtime-tuning: enhanceCompactionPrompt must be a boolean')
  }
  const summaryReasoning = input.summaryReasoning ?? 'lowest'
  if (summaryReasoning !== 'lowest' && summaryReasoning !== 'inherit') {
    throw new Error('runtime-tuning: summaryReasoning must be "lowest" or "inherit"')
  }
  return { enabled, delayMs, maxRetries, enhanceCompactionPrompt, summaryReasoning }
}

/**
 * Pick the least expensive reasoning effort a resolved model supports for
 * compaction summaries: prefer an explicit "off" level, otherwise the first
 * (lowest) advertised level. Returns undefined when reasoning metadata is absent.
 */
export function pickSummaryReasoning(info) {
  const efforts = info?.reasoning?.efforts
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined
  const pick = efforts.find(effort => effort?.id === 'off') ?? efforts[0]
  return typeof pick?.id === 'string' && pick.id.length > 0 ? pick.id : undefined
}

/** Cancellation error compatible with DSH abort handling. */
export function abortError(message = 'request aborted by caller') {
  const error = new Error(message)
  error.name = 'AbortError'
  error.code = 'ABORTED'
  return error
}

/** Combine optional caller and plugin-lifetime signals into one abort signal. */
export function combineSignals(callerSignal, lifetimeSignal) {
  if (callerSignal === undefined || callerSignal === null) return lifetimeSignal
  if (lifetimeSignal === undefined || lifetimeSignal === null) return callerSignal
  if (callerSignal === lifetimeSignal) return callerSignal
  return AbortSignal.any([callerSignal, lifetimeSignal])
}

/**
 * Abortable fixed delay. Resolves true when the delay elapsed, false when a
 * signal aborted first. Never throws.
 */
export function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function failureOfFinish(reason) {
  const failure = reason?.failure ?? {}
  return {
    code: typeof failure.code === 'string' && failure.code.length > 0 ? failure.code : 'UNKNOWN',
    message: typeof failure.message === 'string' && failure.message.length > 0
      ? failure.message
      : 'model request failed',
    ...(typeof failure.status === 'number' ? { status: failure.status } : {}),
  }
}

function failureOfThrown(error) {
  const failure = error?.failure ?? {}
  const code = typeof error?.code === 'string' && error.code.length > 0
    ? error.code
    : typeof failure.code === 'string' && failure.code.length > 0 ? failure.code : 'UNKNOWN'
  const message = typeof error?.message === 'string' && error.message.length > 0
    ? error.message
    : 'model request failed'
  const status = typeof error?.status === 'number' ? error.status : failure.status
  return { code, message, ...(typeof status === 'number' ? { status } : {}) }
}

function short(text, limit = 300) {
  const value = String(text ?? '')
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function eventFailure(failure) {
  const value = failure ?? {}
  return {
    message: typeof value.message === 'string' && value.message.length > 0 ? value.message : 'model request failed',
    code: typeof value.code === 'string' && value.code.length > 0 ? value.code : 'UNKNOWN',
    ...(typeof value.status === 'number' ? { status: value.status } : {}),
    ...(typeof value.providerRetryAfterMs === 'number' ? { providerRetryAfterMs: value.providerRetryAfterMs } : {}),
    ...(typeof value.requestId === 'string' ? { requestId: value.requestId } : {}),
    ...(typeof value.offloadImages === 'number' ? { offloadImages: value.offloadImages } : {}),
  }
}

function appendSessionEvent(agent, type, data, logger) {
  try {
    if (typeof agent?.session?.append === 'function') {
      agent.session.append(type, data)
      return true
    }
  } catch (error) {
    try {
      logger?.warn?.(`runtime-tuning: could not append ${type}: ${short(error?.message ?? String(error))}`)
    } catch {
      // best effort logging only
    }
  }
  return false
}

function logRetry(logger, info) {
  try {
    const detail = `provider=${info.provider} code=${info.failure.code}`
      + (info.model === undefined ? '' : ` model=${info.model}`)
      + (info.purpose === undefined ? '' : ` purpose=${info.purpose}`)
      + (info.failure.status === undefined ? '' : ` status=${info.failure.status}`)
      + (info.turn === undefined ? '' : ` turn=${info.turn} step=${info.step}`)
    logger?.info?.(
      `runtime-tuning: retry ${info.attempt}/${info.maxRetries} in ${info.delayMs}ms (${detail}): ${short(info.failure.message)}`,
    )
  } catch {
    // Logging must never break retry delivery.
  }
}

/**
 * Add explicit retention requirements to the shipped compaction instruction.
 * Only the final instruction message changes, so the replayed conversation
 * prefix/tools/system prompt stay byte-identical for provider cache reuse.
 */
export function enhanceCompactionOptions(options) {
  if (options?.purpose !== 'compaction' || !Array.isArray(options.messages)) return options
  for (let index = options.messages.length - 1; index >= 0; index -= 1) {
    const message = options.messages[index]
    if (message?.role !== 'user' || !Array.isArray(message.content)) continue
    let changed = false
    const content = message.content.map(block => {
      if (block?.type !== 'text' || typeof block.text !== 'string') return block
      if (!block.text.includes(COMPACTION_INSTRUCTION_MARKER)) return block
      if (block.text.includes(RETENTION_MARKER)) return block
      changed = true
      return { ...block, text: `${block.text}\n\n${COMPACTION_RETENTION_REQUIREMENTS}` }
    })
    if (!changed) continue
    const messages = [...options.messages]
    messages[index] = { ...message, content }
    return { ...options, messages }
  }
  return options
}

/**
 * Retry one direct (non-agent-loop) request inside the llm/stream waterfall.
 * Each attempt's chunks are buffered. A failed attempt is discarded and
 * retried after the fixed delay; only a successful attempt is yielded. When
 * retries are exhausted the last failed attempt's chunks/error are delivered.
 */
export async function* resilientDirectStream({
  options,
  config,
  dispatch,
  lifetimeSignal,
  logger,
  enhanceCompactionPrompt = true,
  onRetry,
  sleepFn = sleep,
}) {
  const callerSignal = options.signal
  const baseOptions = enhanceCompactionPrompt ? enhanceCompactionOptions(options) : options
  let retries = 0
  for (;;) {
    const combined = combineSignals(callerSignal, lifetimeSignal)
    if (combined?.aborted) {
      throw abortError(lifetimeSignal?.aborted ? 'runtime-tuning plugin disposed' : 'request aborted by caller')
    }
    const attemptOptions = { ...baseOptions, signal: combined }
    const chunks = []
    let completed = false
    let finishReason
    let thrown
    try {
      for await (const chunk of dispatch(attemptOptions)) {
        chunks.push(chunk)
        if (chunk?.type === 'finish') {
          completed = true
          finishReason = chunk.reason
        }
      }
    } catch (error) {
      thrown = error
    }
    if (callerSignal?.aborted || lifetimeSignal?.aborted) {
      throw abortError(lifetimeSignal?.aborted ? 'runtime-tuning plugin disposed' : 'request aborted by caller')
    }
    let failure
    if (thrown !== undefined) {
      failure = failureOfThrown(thrown)
    } else if (!completed) {
      failure = { code: 'STREAM_CLOSED', message: 'model stream ended without a terminal finish chunk' }
    } else if (finishReason?.kind === 'error' || finishReason?.kind === 'aborted') {
      failure = failureOfFinish(finishReason)
    }
    if (failure === undefined) {
      for (const chunk of chunks) yield chunk
      return
    }
    if (!RECOVERY_OWNED_CODES.has(failure.code) && retries < config.maxRetries) {
      retries += 1
      const info = {
        attempt: retries,
        maxRetries: config.maxRetries,
        delayMs: config.delayMs,
        failure,
        provider: options.provider,
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
      }
      onRetry?.(info)
      logRetry(logger, info)
      const waited = await sleepFn(config.delayMs, combineSignals(callerSignal, lifetimeSignal))
      if (!waited || callerSignal?.aborted || lifetimeSignal?.aborted) {
        throw abortError(lifetimeSignal?.aborted ? 'runtime-tuning plugin disposed' : 'request aborted by caller')
      }
      continue
    }
    if (thrown !== undefined) throw thrown
    for (const chunk of chunks) yield chunk
    if (!completed) {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: failure.message, code: failure.code, ...(failure.status === undefined ? {} : { status: failure.status }) } },
      }
    }
    return
  }
}

/**
 * Agent-level retry controller for main sessions, subagents, and agent-team
 * members on the `agent/request-finish` waterfall. It delegates first so
 * compaction and image-offload recoveries can return an immediate `retry`,
 * and only schedules the fixed 5s retry when an attempt failed and downstream
 * declined. Successful attempts always delegate untouched; in particular a
 * `max-tokens` cut that compaction wants to resend must not be treated as an
 * error by this plugin.
 */
export function createAgentRetryHandler({ config, lifetimeSignal, logger, sleepFn = sleep }) {
  const states = new WeakMap()
  return async function handleRequestFinish(payload, next) {
    const { agent, turn, step, config: callConfig, reason, signal } = payload
    if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return next()
    if (signal?.aborted || lifetimeSignal?.aborted) return next()
    const provider = callConfig?.provider ?? 'unknown'
    const model = callConfig?.model
    const failure = reason.failure ?? {}
    let downstream
    let downstreamError
    try {
      downstream = await next()
    } catch (error) {
      downstreamError = error
    }
    if (signal?.aborted || lifetimeSignal?.aborted) return undefined
    if (downstream?.kind === 'retry') return downstream
    if (downstream !== undefined && downstream !== null) return downstream
    if (downstreamError !== undefined) {
      try {
        logger?.warn?.(`runtime-tuning: downstream request-finish recovery failed: ${short(downstreamError?.message ?? String(downstreamError))}`)
      } catch {
        // best effort logging only
      }
    }
    const failureData = eventFailure(failure)
    if (RECOVERY_OWNED_CODES.has(failureData.code)) return undefined
    const key = `${turn}:${step}:${provider}`
    let state = states.get(agent)
    if (state === undefined || state.key !== key) {
      state = { key, retries: 0, retryId: randomUUID() }
      states.set(agent, state)
    }
    if (state.retries >= config.maxRetries) return undefined
    state.retries += 1
    const info = {
      attempt: state.retries,
      maxRetries: config.maxRetries,
      delayMs: config.delayMs,
      provider,
      ...(model === undefined ? {} : { model }),
      turn,
      step,
      failure: failureData,
    }
    logRetry(logger, info)
    const retryId = state.retryId ??= randomUUID()
    const policyKey = JSON.stringify(['runtime-tuning', config.delayMs, config.maxRetries])
    appendSessionEvent(agent, 'llm/retry', {
      retryId,
      turn,
      step,
      provider,
      mode: 'always',
      policyKey,
      retry: state.retries,
      delayMs: config.delayMs,
      failure: failureData,
    }, logger)
    const waited = await sleepFn(config.delayMs, combineSignals(signal, lifetimeSignal))
    if (!waited || signal?.aborted || lifetimeSignal?.aborted) return undefined
    appendSessionEvent(agent, 'llm/retry-started', {
      retryId,
      turn,
      step,
      retry: state.retries,
    }, logger)
    return { kind: 'retry' }
  }
}
