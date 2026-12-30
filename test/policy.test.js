import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

function compactionBlocks() {
  return [...patch.matchAll(/^[ \t]*- id: compaction-basic\n[ \t]+name: '@deepseek-ai\/dsh-compaction-basic'\n[ \t]+config:\n((?:[ \t]+.*\n?)+)/gm)]
    .map(match => match[1])
}

function numberIn(block, key) {
  const match = new RegExp('^[ \\t]+' + key + ': ([0-9.]+)$', 'm').exec(block)
  assert.ok(match, 'missing ' + key)
  return Number(match[1])
}

/** Instruction budget (tokens) covering the stock instruction + retention requirements. */
const INSTRUCTION_BUDGET = 1024

function checkPolicy({ name, window, reserved, config }) {
  const { thresholdRatio, headroomTokens, maxTokens: summaryMaxTokens, retainTail, retainRatio } = config
  const threshold = Math.floor(Math.min(window * thresholdRatio, window - headroomTokens))
  const retain = retainTail ? Math.floor((window - reserved) * retainRatio) : 0
  const room = window - threshold
  const margin = Math.min(32768, room / 4)
  const fittedSummary = Math.min(summaryMaxTokens, Math.floor(room - margin))
  assert.ok(fittedSummary >= Math.min(16384, summaryMaxTokens), name + ': summary output room is too small')
  // Normal pressure: shadowed region <= threshold - retain; summary prompt adds the
  // instruction, output is capped at summaryMaxTokens. Everything must fit the window.
  const normalWorst = threshold - retain + INSTRUCTION_BUDGET + summaryMaxTokens
  // Overflow recovery: the failed request's prompt was at most window - reserved
  // (its declared output reservation). The summary replays all but the last node,
  // then appends the instruction and requests at most summaryMaxTokens.
  const overflowWorst = (window - reserved) + INSTRUCTION_BUDGET + summaryMaxTokens
  assert.ok(normalWorst <= window, name + ': normal summary worst case exceeds window: ' + normalWorst)
  assert.ok(overflowWorst <= window, name + ': overflow summary worst case exceeds window: ' + overflowWorst)
  assert.ok(summaryMaxTokens + INSTRUCTION_BUDGET <= reserved, name + ': summary output must fit the request reservation')
  return { threshold, retain, normalWorst, overflowWorst }
}

test('all five presets carry the tuned compaction policy and opencode-go keeps its own', () => {
  const blocks = compactionBlocks()
  assert.equal(blocks.length, 5, 'expected compaction-basic config in all five presets')
  for (const block of blocks) {
    assert.equal(numberIn(block, 'thresholdRatio'), 0.95)
    assert.equal(numberIn(block, 'headroomTokens'), 20192)
    assert.equal(numberIn(block, 'maxTokens'), 10000)
    assert.match(block, /^\s+retainTail: true$/m)
    assert.equal(numberIn(block, 'retainRatio'), 0.16)
    assert.equal(numberIn(block, 'maxOverflowRetries'), 2)
    assert.match(block, /modelPolicies:\n\s+- provider: opencode-go\n\s+model: deepseek-v4\.1-flash\n\s+thresholdRatio: 0\.8\n\s+headroomTokens: 449536\n\s+maxTokens: 65536\n\s+retainTail: true\n\s+retainRatio: 0\.16\n\s+maxOverflowRetries: 1/)
  }
  assert.doesNotMatch(patch, /compactionRetries/, 'DSH 0.4 rejects the removed compactionRetries key')
})

test('compaction triggers near 256K and summary prompt + output stay inside the target windows', () => {
  const config = { thresholdRatio: 0.95, headroomTokens: 20192, maxTokens: 10000, retainTail: true, retainRatio: 0.16 }
  const gpt = checkPolicy({ name: 'target 272K', window: 272000, reserved: 12000, config })
  assert.deepEqual(gpt, { threshold: 251808, retain: 41600, normalWorst: 221232, overflowWorst: 271024 })
  const a3 = checkPolicy({ name: 'a3 271K', window: 271000, reserved: 12000, config })
  assert.deepEqual(a3, { threshold: 250808, retain: 41440, normalWorst: 220392, overflowWorst: 270024 })
})

test('opencode-go stays on its original 1M / 384K policy', () => {
  const config = { thresholdRatio: 0.8, headroomTokens: 449536, maxTokens: 65536, retainTail: true, retainRatio: 0.16 }
  const result = checkPolicy({ name: 'opencode-go 1M', window: 1000000, reserved: 384000, config })
  assert.deepEqual(result, { threshold: 550464, retain: 98560, normalWorst: 518464, overflowWorst: 682560 })
})

test('runtime-tuning bundle disables llm-retry and fixes retry budget to 5s / 1000', () => {
  assert.match(patch, /^- id: llm-retry\n  disabled: true$/m)
  const block = /- id: runtime-tuning\n      name: dsh-runtime-tuning\n      config:\n((?:        .*\n)+)/.exec(patch)
  assert.ok(block, 'runtime-tuning row missing')
  for (const line of ['enabled: true', 'delayMs: 5000', 'maxRetries: 1000', 'enhanceCompactionPrompt: true', 'summaryReasoning: lowest']) {
    assert.match(block[1], new RegExp('^        ' + line + '$', 'm'), line + ' missing')
  }
})
