import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createAgentRetryHandler,
  enhanceCompactionOptions,
  normalizeConfig,
  pickSummaryReasoning,
  resilientDirectStream,
} from '../src/retry.js'

const collect = async (iterable) => {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

const text = (value) => ({ type: 'text-delta', index: 0, text: value })
const okFinish = { type: 'finish', reason: { kind: 'stop' } }
const errorFinish = (code, message = 'provider failed', extra = {}) => ({
  type: 'finish',
  reason: { kind: 'error', failure: { code, message, ...extra } },
})

const directConfig = { delayMs: 5000, maxRetries: 1000 }

function makeDirectRunner(script, options = {}) {
  const config = options.config ?? directConfig
  const delays = []
  let calls = 0
  const seen = []
  const dispatch = async function* (requestOptions) {
    const step = script[calls] ?? script[script.length - 1]
    calls += 1
    seen.push(requestOptions)
    if (step.throws !== undefined) throw step.throws
    for (const chunk of step.chunks ?? []) yield chunk
  }
  const requestOptions = {
    provider: 'mock-provider',
    model: 'mock-model',
    purpose: options.purpose ?? 'compaction',
    messages: options.messages ?? [{ role: 'user', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.\n\nInclude: progress' }] }],
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
  const run = async () => collect(resilientDirectStream({
    options: requestOptions,
    config,
    dispatch,
    lifetimeSignal: options.lifetime?.signal,
    enhanceCompactionPrompt: options.enhance ?? true,
    sleepFn: async (ms) => {
      delays.push(ms)
      return options.sleepResult === undefined ? true : options.sleepResult
    },
  }))
  return { run, delays, seen, calls: () => calls }
}

test('normalizeConfig defaults to fixed 5s and 1000 retries', () => {
  assert.deepEqual(normalizeConfig(undefined), { enabled: true, delayMs: 5000, maxRetries: 1000, enhanceCompactionPrompt: true, summaryReasoning: 'lowest' })
  assert.throws(() => normalizeConfig({ delayMs: -1 }), /delayMs/)
  assert.throws(() => normalizeConfig({ delayMs: Infinity }), /delayMs/)
  assert.throws(() => normalizeConfig({ maxRetries: 1.5 }), /maxRetries/)
  assert.throws(() => normalizeConfig({ maxRetries: -1 }), /maxRetries/)
  assert.throws(() => normalizeConfig({ unknown: true }), /unknown config key/)
  assert.throws(() => normalizeConfig({ enabled: 'yes' }), /enabled/)
  assert.throws(() => normalizeConfig({ enhanceCompactionPrompt: 1 }), /enhanceCompactionPrompt/)
  assert.throws(() => normalizeConfig({ summaryReasoning: 'high' }), /summaryReasoning/)
  assert.equal(normalizeConfig({ summaryReasoning: 'inherit' }).summaryReasoning, 'inherit')
})

test('direct retry covers all structured failure shapes and discards failed partial output', async () => {
  const cases = [
    ['unknown code', { chunks: [errorFinish('TOTALLY_UNKNOWN_CODE')] }],
    ['upstream_error', { chunks: [errorFinish('upstream_error', 'upstream_error: gateway failed', { status: 502 })] }],
    ['gateway_concurrency_limit', { chunks: [errorFinish('gateway_concurrency_limit', 'gateway_concurrency_limit', { status: 429 })] }],
    ['PI_AI_ERROR', { chunks: [errorFinish('PI_AI_ERROR', 'pi-ai stream error')] }],
    ['HTTP 400', { chunks: [errorFinish('INVALID_REQUEST', 'bad request', { status: 400 })] }],
    ['HTTP 401', { chunks: [errorFinish('AUTH', 'unauthorized', { status: 401 })] }],
    ['HTTP 403', { chunks: [errorFinish('AUTH', 'forbidden', { status: 403 })] }],
    ['HTTP 429', { chunks: [errorFinish('RATE_LIMIT', 'too many requests', { status: 429 })] }],
    ['HTTP 500', { chunks: [errorFinish('SERVER', 'internal error', { status: 500 })] }],
    ['HTTP 503', { chunks: [errorFinish('SERVER', 'unavailable', { status: 503 })] }],
    ['empty response', { chunks: [errorFinish('EMPTY_RESPONSE', 'no content')] }],
    ['protocol error in HTTP 200 stream', { chunks: [text('partial'), errorFinish('PI_AI_ERROR', 'Error Code gateway_concurrency_limit: upstream_error')] }],
    ['thrown network error', { throws: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }],
    ['thrown arbitrary error', { throws: new Error('connection closed') }],
    ['stream ends without finish', { chunks: [text('partial without terminal')] }],
    ['aborted finish without caller abort', { chunks: [{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'STREAM_ABORTED', message: 'upstream closed stream' } } }] }],
  ]
  for (const [name, failureStep] of cases) {
    const runner = makeDirectRunner([failureStep, { chunks: [text('recovered'), okFinish] }], { config: { delayMs: 5000, maxRetries: 5 } })
    const chunks = await runner.run()
    assert.equal(runner.calls(), 2, name + ': should retry exactly once then succeed')
    assert.deepEqual(runner.delays, [5000], name + ': must wait fixed 5000ms')
    assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['recovered'], name + ': must discard failed partial output')
  }
})

test('normal reply text containing error codes, JSON and markdown never triggers a retry', async () => {
  const normalText = [
    'upstream_error gateway_concurrency_limit PI_AI_ERROR HTTP 500 429',
    '{"error":{"code":"upstream_error","message":"gateway_concurrency_limit"}}',
    '## Errors',
    '- PI_AI_ERROR: simulated failure',
    '- Error Code gateway_concurrency_limit: upstream_error',
  ].join('\n')
  const runner = makeDirectRunner([{ chunks: [text(normalText), okFinish] }])
  const chunks = await runner.run()
  assert.equal(runner.calls(), 1)
  assert.deepEqual(runner.delays, [])
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), normalText)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
})

test('max-tokens and tool-calls finishes are successful and never retried', async () => {
  for (const reason of [{ kind: 'max-tokens' }, { kind: 'tool-calls' }]) {
    const runner = makeDirectRunner([{ chunks: [{ type: 'finish', reason }] }])
    const chunks = await runner.run()
    assert.equal(runner.calls(), 1)
    assert.deepEqual(runner.delays, [])
    assert.equal(chunks[0].reason.kind, reason.kind)
  }
})

test('direct retries are fixed-delay, no jitter/backoff, and cap at exactly maxRetries', async () => {
  const failure = { chunks: [text('partial '), errorFinish('upstream_error', 'always fails')] }
  const capped = makeDirectRunner([failure], { config: { delayMs: 5000, maxRetries: 2 } })
  const chunks = await capped.run()
  assert.equal(capped.calls(), 3, '1 initial attempt + 2 retries')
  assert.deepEqual(capped.delays, [5000, 5000])
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'upstream_error')

  const defaults = makeDirectRunner([failure], { config: directConfig })
  const finalChunks = await defaults.run()
  assert.equal(defaults.calls(), 1001, '1 initial attempt + 1000 default retries')
  assert.equal(defaults.delays.length, 1000)
  assert.ok(defaults.delays.every(delay => delay === 5000), 'every retry delay must be exactly 5000ms')
  assert.equal(finalChunks.at(-1).reason.kind, 'error')

  const thrownRunner = makeDirectRunner([{ throws: new Error('always broken') }], { config: { delayMs: 5000, maxRetries: 1 } })
  await assert.rejects(thrownRunner.run, /always broken/)
  assert.equal(thrownRunner.calls(), 2)
  assert.deepEqual(thrownRunner.delays, [5000])
})

test('direct retry stops immediately on caller cancel or plugin disposal', async () => {
  const ac = new AbortController()
  ac.abort()
  let calls = 0
  await assert.rejects(async () => {
    for await (const _ of resilientDirectStream({
      options: { provider: 'p', model: 'm', purpose: 'session-title', messages: [], signal: ac.signal },
      config: directConfig,
      dispatch: async function* () { calls += 1; yield okFinish },
    })) { /* drain */ }
  }, err => err.name === 'AbortError')
  assert.equal(calls, 0)

  const runtimeAC = new AbortController()
  let retryCalls = 0
  const started = collect(resilientDirectStream({
    options: { provider: 'p', model: 'm', purpose: 'compaction', messages: [] },
    config: { delayMs: 5000, maxRetries: 1000 },
    dispatch: async function* () { retryCalls += 1; yield errorFinish('upstream_error') },
    lifetimeSignal: runtimeAC.signal,
  }))
  setTimeout(() => runtimeAC.abort(), 25)
  const at = Date.now()
  await assert.rejects(started, err => err.name === 'AbortError')
  assert.ok(Date.now() - at < 2000, 'abort must cancel the retry wait promptly')
  assert.equal(retryCalls, 1)
})

test('compaction prompt is enhanced while prefix messages stay untouched; other purposes are not', () => {
  const first = { role: 'assistant', content: [{ type: 'text', text: 'earlier' }] }
  const instruction = { role: 'user', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.\n\nInclude: progress' }] }
  const options = { purpose: 'compaction', messages: [first, instruction] }
  const enhanced = enhanceCompactionOptions(options)
  assert.notEqual(enhanced, options)
  assert.equal(enhanced.messages[0], first, 'earlier prefix message object must be preserved')
  assert.notEqual(enhanced.messages[1], instruction)
  const textOut = enhanced.messages[1].content[0].text
  assert.match(textOut, /ADDITIONAL CHECKPOINT RETENTION REQUIREMENTS/)
  assert.match(textOut, /Current task goal/)
  assert.match(textOut, /constraints/)
  assert.match(textOut, /Key decisions/)
  assert.match(textOut, /tool-call results/)
  assert.match(textOut, /Completed work/)
  assert.match(textOut, /Execution progress/)
  assert.equal(options.messages[1].content[0].text, instruction.content[0].text, 'original options must not be mutated')
  assert.equal(enhanceCompactionOptions(enhanced), enhanced, 'already enhanced options are idempotent')

  const title = { purpose: 'session-title', messages: [instruction] }
  assert.equal(enhanceCompactionOptions(title), title)
})

test('direct retry delivers enhanced compaction request to the adapter', async () => {
  const runner = makeDirectRunner([{ chunks: [okFinish] }])
  await runner.run()
  assert.equal(runner.calls(), 1)
  const sent = runner.seen[0]
  assert.match(sent.messages.at(-1).content[0].text, /ADDITIONAL CHECKPOINT RETENTION REQUIREMENTS/)
})

const agentPayload = (agent, over = {}) => {
  const { failure, provider, ...rest } = over
  return {
    agent,
    turn: 1,
    step: 1,
    config: { provider: provider ?? 'mock-provider', model: 'mock-model' },
    reason: { kind: 'error', failure: failure ?? { code: 'UNKNOWN_CUSTOM_CODE', message: 'boom' } },
    signal: new AbortController().signal,
    ...rest,
  }
}

test('agent retry handler retries every failure code at fixed 5s regardless of whitelist', async () => {
  const delays = []
  const handler = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 1000 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn() {} },
    sleepFn: async (ms) => { delays.push(ms); return true },
  })
  const codes = ['UNKNOWN_CUSTOM_CODE', 'upstream_error', 'gateway_concurrency_limit', 'PI_AI_ERROR', 'EMPTY_RESPONSE', 'HTTP_418', 'STREAM_CLOSED']
  for (const [index, code] of codes.entries()) {
    const agent = { id: 'agent-' + index }
    const decision = await handler(agentPayload(agent, { failure: { code, message: 'failure ' + code, status: 500 } }), async () => undefined)
    assert.deepEqual(decision, { kind: 'retry' }, code + ' must retry')
  }
  assert.equal(delays.length, codes.length)
  assert.ok(delays.every(delay => delay === 5000), 'fixed 5000ms delay, no backoff/jitter')
})
test('agent retry handler delegates successful finishes and max-tokens cuts without waiting', async () => {
  let sleeps = 0
  let nextCalls = 0
  const handler = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 1000 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn() {} },
    sleepFn: async () => { sleeps += 1; return true },
  })
  const next = async () => { nextCalls += 1; return { kind: 'retry' } }
  for (const reason of [{ kind: 'stop' }, { kind: 'max-tokens', maxTokens: 1000 }, { kind: 'tool-calls' }]) {
    assert.deepEqual(await handler(agentPayload({ id: 'ok' }, { reason }), next), { kind: 'retry' })
  }
  assert.equal(nextCalls, 3)
  assert.equal(sleeps, 0, 'non-failure finishes must never enter the retry wait')
})

test('agent retry handler caps at maxRetries, resets per step, and honors downstream recovery', async () => {
  const delays = []
  let nextCalls = 0
  const handler = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 2 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn() {} },
    sleepFn: async (ms) => { delays.push(ms); return true },
  })
  const nextUndefined = async () => { nextCalls += 1; return undefined }
  const agent = { id: 'a' }
  assert.deepEqual(await handler(agentPayload(agent), nextUndefined), { kind: 'retry' })
  assert.deepEqual(await handler(agentPayload(agent), nextUndefined), { kind: 'retry' })
  assert.equal(await handler(agentPayload(agent), nextUndefined), undefined, 'third failure exhausts 2 retries')
  assert.deepEqual(delays, [5000, 5000])
  assert.equal(nextCalls, 3)
  assert.deepEqual(await handler(agentPayload(agent, { step: 2 }), nextUndefined), { kind: 'retry' }, 'new step gets a fresh budget')

  const downstream = async () => ({ kind: 'retry' })
  const before = delays.length
  assert.deepEqual(await handler(agentPayload(agent, { step: 3 }), downstream), { kind: 'retry' })
  assert.equal(delays.length, before, 'compaction/image-offload retry must return immediately without 5s wait')

  const throwingDownstream = async () => { throw new Error('downstream broke') }
  const warnings = []
  const handlerWarn = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 1 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn: (m) => warnings.push(m) },
    sleepFn: async () => true,
  })
  assert.deepEqual(await handlerWarn(agentPayload({ id: 'b' }), throwingDownstream), { kind: 'retry' }, 'original failure still retries')
  assert.ok(warnings.length >= 1)
})

test('agent retry handler stops on caller cancel or plugin disposal', async () => {
  let slept = 0
  const handler = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 1000 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn() {} },
    sleepFn: async (ms, signal) => {
      slept += 1
      await new Promise(resolve => {
        if (signal?.aborted) return resolve()
        signal?.addEventListener('abort', resolve, { once: true })
      })
      return !signal?.aborted
    },
  })
  const ac = new AbortController()
  const running = handler(agentPayload({ id: 'c' }, { signal: ac.signal }), async () => undefined)
  setTimeout(() => ac.abort(), 10)
  assert.equal(await running, undefined)
  assert.equal(slept, 1)
  assert.equal(await handler(agentPayload({ id: 'd' }, { signal: ac.signal }), async () => undefined), undefined)

  const lifetime = new AbortController()
  lifetime.abort()
  let sleepCalls = 0
  const disposed = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 1000 },
    lifetimeSignal: lifetime.signal,
    logger: { info() {}, warn() {} },
    sleepFn: async () => { sleepCalls += 1; return true },
  })
  assert.equal(await disposed(agentPayload({ id: 'e' }), async () => undefined), undefined)
  assert.equal(sleepCalls, 0)

  const syncAbort = new AbortController()
  syncAbort.abort()
  let nextRan = 0
  const early = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 1000 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn() {} },
    sleepFn: async () => { throw new Error('must not sleep') },
  })
  assert.equal(await early(agentPayload({ id: 'f' }, { signal: syncAbort.signal }), async () => { nextRan += 1; return undefined }), undefined)
  assert.equal(nextRan, 1)
})
test('pickSummaryReasoning prefers off then the lowest advertised effort', () => {
  assert.equal(pickSummaryReasoning({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }), 'low')
  assert.equal(pickSummaryReasoning({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }), 'off')
  assert.equal(pickSummaryReasoning({ reasoning: { efforts: [{ id: 'high' }] } }), 'high')
  assert.equal(pickSummaryReasoning({}), undefined)
  assert.equal(pickSummaryReasoning(undefined), undefined)
})
test('recovery-owned failures are not retried after downstream recovery declines', async () => {
  for (const code of ['CONTEXT_WINDOW_EXCEEDED', 'IMAGE_OFFLOAD_REQUIRED', 'NO_ADAPTER']) {
    const direct = makeDirectRunner([{ chunks: [errorFinish(code, 'owned upstream')] }], { config: { delayMs: 5000, maxRetries: 5 } })
    const chunks = await direct.run()
    assert.equal(direct.calls(), 1, code + ' direct must not retry')
    assert.deepEqual(direct.delays, [])
    assert.equal(chunks.at(-1).reason.failure.code, code)

    let sleeps = 0
    const handler = createAgentRetryHandler({
      config: { delayMs: 5000, maxRetries: 5 },
      lifetimeSignal: new AbortController().signal,
      logger: { info() {}, warn() {} },
      sleepFn: async () => { sleeps += 1; return true },
    })
    const decision = await handler(agentPayload({ id: 'owned-' + code }, { failure: { code, message: 'owned upstream' } }), async () => undefined)
    assert.equal(decision, undefined, code + ' agent must not retry after downstream declines')
    assert.equal(sleeps, 0)
  }
})

test('agent retries append llm/retry and llm/retry-started events in stock order', async () => {
  const events = []
  const agent = { id: 'evt-agent', session: { append(type, data) { events.push({ type, data }) } } }
  const handler = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 2 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn() {} },
    sleepFn: async () => true,
  })
  const failure = { code: 'upstream_error', message: 'upstream_error: gateway', status: 502, requestId: 'req-123' }
  assert.deepEqual(await handler(agentPayload(agent, { failure }), async () => undefined), { kind: 'retry' })
  assert.equal(events.length, 2)
  assert.equal(events[0].type, 'llm/retry')
  assert.equal(events[0].data.mode, 'always')
  assert.equal(events[0].data.retry, 1)
  assert.equal(events[0].data.delayMs, 5000)
  assert.equal(events[0].data.turn, 1)
  assert.equal(events[0].data.step, 1)
  assert.equal(events[0].data.provider, 'mock-provider')
  assert.equal(events[0].data.failure.code, 'upstream_error')
  assert.equal(events[0].data.failure.status, 502)
  assert.equal(events[0].data.failure.requestId, 'req-123')
  assert.match(events[0].data.policyKey, /5000/)
  assert.equal(events[1].type, 'llm/retry-started')
  assert.equal(events[1].data.retryId, events[0].data.retryId)
  assert.equal(events[1].data.retry, 1)

  events.length = 0
  const ac = new AbortController()
  const handlerAbort = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 2 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn() {} },
    sleepFn: async () => { ac.abort(); return false },
  })
  assert.equal(await handlerAbort(agentPayload(agent, { signal: ac.signal, failure }), async () => undefined), undefined)
  assert.deepEqual(events.map(e => e.type), ['llm/retry'], 'cancelled wait must not append retry-started')
})

test('direct streams never append agent retry events; a disconnected event append does not block retries', async () => {
  const agent = { id: 'evt-fail', session: { append() { throw new Error('session closed') } } }
  const warnings = []
  const handler = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 1 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn: (m) => warnings.push(m) },
    sleepFn: async () => true,
  })
  assert.deepEqual(await handler(agentPayload(agent), async () => undefined), { kind: 'retry' })
  assert.ok(warnings.some(w => /could not append llm\/retry/.test(w)))
})
test('multiple retries in one step reuse the same retryId like the stock always policy', async () => {
  const events = []
  const agent = { id: 'evt-multi', session: { append(type, data) { events.push({ type, data }) } } }
  let waits = 0
  const handler = createAgentRetryHandler({
    config: { delayMs: 5000, maxRetries: 3 },
    lifetimeSignal: new AbortController().signal,
    logger: { info() {}, warn() {} },
    sleepFn: async () => { waits += 1; return true },
  })
  assert.deepEqual(await handler(agentPayload(agent), async () => undefined), { kind: 'retry' })
  assert.deepEqual(await handler(agentPayload(agent), async () => undefined), { kind: 'retry' })
  assert.equal(waits, 2)
  const retryEvents = events.filter(e => e.type === 'llm/retry')
  assert.deepEqual(retryEvents.map(e => e.data.retry), [1, 2])
  assert.equal(retryEvents[0].data.retryId, retryEvents[1].data.retryId)
  assert.equal(events.filter(e => e.type === 'llm/retry-started').length, 2)
})
