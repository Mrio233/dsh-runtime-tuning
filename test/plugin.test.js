import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const text = (value) => ({ type: 'text-delta', index: 0, text: value })
const okFinish = { type: 'finish', reason: { kind: 'stop' } }
const errorFinish = (code, message = 'provider failed') => ({
  type: 'finish',
  reason: { kind: 'error', failure: { code, message } },
})

function makeHarness() {
  const hooks = { 'llm/stream': [], 'agent/request-finish': [] }
  const cleanups = []
  const info = []
  const warn = []
  let adapter = async function* () { yield okFinish }
  const ctx = {
    logger: {
      info: (message) => info.push(message),
      warn: (message) => warn.push(message),
      debug: () => {},
    },
    llm: {
      stream(options) {
        return dispatch('llm/stream', options, () => adapter(options))
      },
      async resolveModelInfo() { return undefined },
    },
    on(name, fn, options = {}) {
      const entry = { fn }
      if (options.prepend) hooks[name].unshift(entry)
      else hooks[name].push(entry)
      return () => {
        const index = hooks[name].indexOf(entry)
        if (index >= 0) hooks[name].splice(index, 1)
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
  }

  function dispatch(name, args, terminal) {
    const list = hooks[name].slice()
    let index = 0
    const next = () => {
      const hook = list[index]
      index += 1
      if (hook === undefined) return terminal()
      return hook.fn(args, next)
    }
    return next()
  }

  return {
    ctx,
    info,
    warn,
    hooks,
    setAdapter(fn) { adapter = fn },
    setModelInfo(fn) { ctx.llm.resolveModelInfo = fn },
    agentFinish(payload) {
      return dispatch('agent/request-finish', payload, () => undefined)
    },
    async cleanup() {
      hooks['llm/stream'] = []
      hooks['agent/request-finish'] = []
      for (const cleanupFn of cleanups.splice(0)) await cleanupFn()
    },
  }
}

const compactionOptions = () => ({
  provider: 'mock-provider',
  model: 'mock-model',
  purpose: 'compaction',
  messages: [
    { role: 'assistant', content: [{ type: 'text', text: 'earlier' }] },
    { role: 'user', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.\n\nInclude: progress' }] },
  ],
})

test('apply registers prepended hooks and validates config', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { delayMs: 5, maxRetries: 2 })
  assert.equal(harness.hooks['llm/stream'].length, 1)
  assert.equal(harness.hooks['agent/request-finish'].length, 1)
  await harness.cleanup()
  assert.equal(harness.hooks['llm/stream'].length, 0)
  assert.throws(() => apply(harness.ctx, { delayMs: -5 }), /delayMs/)
  const disabled = makeHarness()
  apply(disabled.ctx, { enabled: false })
  assert.equal(disabled.hooks['llm/stream'].length, 0)
})

test('direct requests are retried through llm/stream; normal text with error words is not', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { delayMs: 1, maxRetries: 5 })
  let calls = 0
  const seen = []
  harness.setAdapter(async function* (options) {
    calls += 1
    seen.push(options)
    if (calls === 1) {
      yield text('partial failed attempt')
      yield errorFinish('TOTALLY_UNKNOWN_CODE', 'upstream_error gateway_concurrency_limit')
      return
    }
    yield text('normal answer mentions upstream_error and gateway_concurrency_limit and PI_AI_ERROR')
    yield okFinish
  })
  const chunks = []
  for await (const chunk of harness.ctx.llm.stream(compactionOptions())) chunks.push(chunk)
  assert.equal(calls, 2)
  assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), [
    'normal answer mentions upstream_error and gateway_concurrency_limit and PI_AI_ERROR',
  ])
  assert.match(seen[0].messages.at(-1).content[0].text, /ADDITIONAL CHECKPOINT RETENTION REQUIREMENTS/)
  assert.match(harness.info.join('\n'), /runtime-tuning: retry 1\/5 in 1ms/)

  calls = 0
  harness.setAdapter(async function* () {
    calls += 1
    yield text('{"error":{"code":"upstream_error","message":"gateway_concurrency_limit"}}')
    yield okFinish
  })
  const normal = []
  for await (const chunk of harness.ctx.llm.stream({ ...compactionOptions(), purpose: 'session-title' })) normal.push(chunk)
  assert.equal(calls, 1, 'normal reply text must never trigger a retry')
  assert.equal(normal.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '{"error":{"code":"upstream_error","message":"gateway_concurrency_limit"}}')
  assert.doesNotMatch(JSON.stringify(normal), /ADDITIONAL CHECKPOINT RETENTION REQUIREMENTS/)
})

test('agent-loop requests pass through and retry via agent/request-finish at fixed delay', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { delayMs: 20, maxRetries: 3 })
  let attempts = 0
  harness.setAdapter(async function* (options) {
    attempts += 1
    assert.equal(options.purpose, undefined)
    if (attempts === 1) { yield errorFinish('gateway_concurrency_limit', 'gateway_concurrency_limit'); return }
    yield text('agent recovered')
    yield okFinish
  })
  const agent = { id: 'agent-main' }
  for await (const chunk of harness.ctx.llm.stream({ provider: 'mock-provider', model: 'mock-model', messages: [] })) {
    // First pass is the raw error; llm/stream must not hide it from the agent loop.
    assert.equal(chunk.type, 'finish')
  }
  assert.equal(attempts, 1)
  const payload = {
    agent,
    turn: 1,
    step: 1,
    config: { provider: 'mock-provider', model: 'mock-model' },
    reason: { kind: 'error', failure: { code: 'gateway_concurrency_limit', message: 'gateway_concurrency_limit' } },
    signal: new AbortController().signal,
  }
  const at = Date.now()
  const decision = await harness.agentFinish(payload)
  assert.deepEqual(decision, { kind: 'retry' })
  assert.ok(Date.now() - at >= 18, 'must wait the configured fixed delay')
  const chunks = []
  for await (const chunk of harness.ctx.llm.stream({ provider: 'mock-provider', model: 'mock-model', messages: [] })) chunks.push(chunk)
  assert.equal(attempts, 2)
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'agent recovered')
  assert.match(harness.info.join('\n'), /runtime-tuning: retry 1\/3/)
})

test('downstream compaction/image-offload retry returns immediately without 5s wait; cleanup aborts pending retries', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { delayMs: 5000, maxRetries: 3 })
  harness.hooks['agent/request-finish'].push({ fn: () => Promise.resolve({ kind: 'retry' }) })
  const before = Date.now()
  const decision = await harness.agentFinish({
    agent: { id: 'a' }, turn: 1, step: 1, config: { provider: 'p', model: 'm' },
    reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' } },
    signal: new AbortController().signal,
  })
  assert.deepEqual(decision, { kind: 'retry' })
  assert.ok(Date.now() - before < 1000, 'downstream recovery must not wait for our fixed delay')

  harness.setAdapter(async function* () { yield errorFinish('upstream_error', 'always down') })
  const pending = (async () => {
    const out = []
    for await (const chunk of harness.ctx.llm.stream(compactionOptions())) out.push(chunk)
    return out
  })()
  await new Promise(resolve => setTimeout(resolve, 30))
  const at = Date.now()
  await harness.cleanup()
  await assert.rejects(pending, err => err.name === 'AbortError')
  assert.ok(Date.now() - at < 2000, 'cleanup must cancel the pending retry wait')
})
test('successful finishes and max-tokens cuts delegate without scheduling a retry', async () => {
  const harness = makeHarness()
  apply(harness.ctx, { delayMs: 5000, maxRetries: 3 })
  let nextCalls = 0
  harness.hooks['agent/request-finish'].push({ fn: async () => { nextCalls += 1; return { kind: 'retry' } } })
  const before = Date.now()
  const decision = await harness.agentFinish({
    agent: { id: 'ok' }, turn: 1, step: 1, config: { provider: 'p', model: 'm' },
    reason: { kind: 'max-tokens', maxTokens: 1000 },
    signal: new AbortController().signal,
  })
  assert.deepEqual(decision, { kind: 'retry' })
  assert.equal(nextCalls, 1)
  assert.ok(Date.now() - before < 1000, 'a max-tokens cut must not wait for the failure delay')
  await harness.cleanup()
})
test('compaction summaries use the lowest supported reasoning effort; inherit mode leaves it untouched', async () => {
  for (const summaryReasoning of ['lowest', 'inherit']) {
    const harness = makeHarness()
    apply(harness.ctx, { delayMs: 1, maxRetries: 1, summaryReasoning })
    harness.setModelInfo(async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }))
    let seen
    harness.setAdapter(async function* (options) {
      seen = options
      yield okFinish
    })
    for await (const _ of harness.ctx.llm.stream(compactionOptions())) { /* drain */ }
    if (summaryReasoning === 'lowest') {
      assert.equal(seen.reasoningEffort, 'low')
    } else {
      assert.equal(seen.reasoningEffort, undefined)
    }
  }
})
