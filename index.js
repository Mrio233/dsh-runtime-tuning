/**
 * Host plugin: universal model-request reliability for DeepSeek Harness.
 *
 * - Agent-loop requests (main sessions, subagents, agent-team members) retry
 *   every structured request failure through the agent/request-finish waterfall
 *   at a fixed interval, up to a hard attempt budget.
 * - Direct requests (compaction summaries, session titles, auto review,
 *   timeline reports) retry inside the prepended llm/stream waterfall, buffered
 *   per attempt so partial output never leaks into the next attempt.
 * - Compaction summary prompts are augmented with explicit retention
 *   requirements; the replayed conversation prefix stays byte-identical.
 *
 * Retry decisions use only structured failures (thrown adapter errors, error/
 * aborted finish chunks, missing terminal finish). Response text, reasoning,
 * tool arguments and JSON examples are never scanned for error-like words.
 * @module dsh-runtime-tuning
 */
import {
  createAgentRetryHandler,
  enhanceCompactionOptions,
  normalizeConfig,
  pickSummaryReasoning,
  resilientDirectStream,
} from './src/retry.js'

export const name = 'runtime-tuning'
export const inject = ['llm']

function makeLogger(ctx) {
  try {
    const logger = typeof ctx.logger === 'function' ? ctx.logger(name) : ctx.logger
    if (logger !== undefined && logger !== null && typeof logger.info === 'function') return logger
  } catch {
    // Fall through to the console-backed logger.
  }
  return {
    info: (...args) => console.info(...args),
    warn: (...args) => console.warn(...args),
    debug: (...args) => console.debug(...args),
  }
}

/**
 * Host plugin entry.
 * @param {object} ctx - Cordis plugin context.
 * @param {unknown} rawConfig - raw row config from the Loader.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return
  const logger = makeLogger(ctx)
  const lifetime = new AbortController()
  const bypass = new WeakSet()

  // Re-enter the llm/stream waterfall with a marked request object so our own
  // prepended listener passes it straight to the downstream chain. This is how
  // retries and the compaction prompt transform reach the adapter with new
  // options even though Cordis next() reuses the original arguments.
  const dispatch = async function* dispatchAttempt(options) {
    try {
      bypass.add(options)
      yield* ctx.llm.stream(options)
    } finally {
      bypass.delete(options)
    }
  }

  async function prepareCompaction(options) {
    let prepared = config.enhanceCompactionPrompt ? enhanceCompactionOptions(options) : options
    if (config.summaryReasoning === 'lowest') {
      try {
        const info = await ctx.llm.resolveModelInfo(options.provider, options.model)
        const effort = pickSummaryReasoning(info)
        if (effort !== undefined && effort !== prepared.reasoningEffort) {
          prepared = { ...prepared, reasoningEffort: effort }
        }
      } catch {
        // Model metadata is optional here; fall back to the provider default.
      }
    }
    return prepared
  }

  function directStream(options) {
    if (options.purpose !== 'compaction') {
      return resilientDirectStream({
        options,
        config,
        dispatch,
        lifetimeSignal: lifetime.signal,
        logger,
        enhanceCompactionPrompt: config.enhanceCompactionPrompt,
      })
    }
    return (async function* compactionStream() {
      const prepared = await prepareCompaction(options)
      yield* resilientDirectStream({
        options: prepared,
        config,
        dispatch,
        lifetimeSignal: lifetime.signal,
        logger,
        enhanceCompactionPrompt: false,
      })
    })()
  }

  ctx.on('llm/stream', (options, next) => {
    if (bypass.delete(options)) return next()
    // Agent-loop requests are retried by the agent/request-finish handler below;
    // every direct caller in DSH marks its request with a purpose.
    if (options.purpose === undefined) return next()
    return directStream(options)
  }, { prepend: true })

  const agentHandler = createAgentRetryHandler({
    config,
    lifetimeSignal: lifetime.signal,
    logger,
  })
  ctx.on('agent/request-finish', (payload, next) => agentHandler(payload, next), { prepend: true })

  ctx.effect(() => async () => {
    lifetime.abort(new Error('runtime-tuning plugin disposed'))
  }, 'runtime-tuning: cancel pending retries')

  logger.info?.('runtime-tuning: universal retry active (fixed interval, no error-code whitelist)')
}
