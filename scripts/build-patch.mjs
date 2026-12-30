import fs from 'node:fs'
import path from 'node:path'

const appPresetsDir = process.env.DSH_PRESETS_DIR
  ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-web-app/presets'
const out = process.env.OUT ?? '/Users/mrio/task/project/dsh-runtime-tuning/cordis.patch.yml'

const COMPACTION = {
  thresholdRatio: 0.95,
  // DSH 0.4 no longer deducts the request output cap from the pressure
  // trigger. Keep the old 272K trigger (251,808) by carrying the 12,000-token
  // output reservation plus the old 8,192-token headroom in headroomTokens.
  headroomTokens: 20192,
  maxTokens: 10000,
  retainTail: true,
  retainRatio: 0.16,
  maxOverflowRetries: 2,
  modelPolicies: [
    {
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      thresholdRatio: 0.8,
      // Old trigger: 1M - 384K output reservation - 65,536 headroom = 550,464.
      headroomTokens: 449536,
      maxTokens: 65536,
      retainTail: true,
      retainRatio: 0.16,
      maxOverflowRetries: 1,
    },
  ],
}

function compactionLines(indent) {
  const pad = ' '.repeat(indent)
  const child = pad + '  '
  const lines = [pad + 'config:']
  for (const key of ['thresholdRatio', 'headroomTokens', 'maxTokens', 'retainTail', 'retainRatio', 'maxOverflowRetries']) {
    lines.push(`${child}${key}: ${COMPACTION[key]}`)
  }
  lines.push(`${child}modelPolicies:`)
  for (const policy of COMPACTION.modelPolicies) {
    lines.push(`${child}  - provider: ${policy.provider}`)
    lines.push(`${child}    model: ${policy.model}`)
    for (const key of ['thresholdRatio', 'headroomTokens', 'maxTokens', 'retainTail', 'retainRatio', 'maxOverflowRetries']) {
      lines.push(`${child}    ${key}: ${policy[key]}`)
    }
  }
  return lines
}

function overrideFromPreset(name, text) {
  const raw = text.split('\n')
  const insertAt = raw.findIndex(line => line === '- insert:')
  if (insertAt < 0) throw new Error(name + ': no - insert: wrapper')
  const dedented = raw.slice(insertAt + 1).map(line => line.startsWith('    ') ? line.slice(4) : line)
  const outLines = []
  let inserted = false
  for (let i = 0; i < dedented.length; i += 1) {
    const line = dedented[i]
    outLines.push(line)
    if (line.trim() === "name: '@deepseek-ai/dsh-compaction-basic'") {
      const rowLine = outLines[outLines.length - 2]
      const m = /^(\s*)- id: compaction-basic$/.exec(rowLine)
      if (!m) throw new Error(name + ': compaction-basic row not directly before name')
      outLines.push(...compactionLines(m[1].length + 2))
      inserted = true
    }
  }
  if (!inserted) throw new Error(name + ': compaction-basic row not found')
  return outLines.join('\n').replace(/\n+$/, '')
}

const header = `# dsh-runtime-tuning bundle patch (generated for DSH 0.4.0-rc.2)
# - disables the built-in dsh-llm-retry policy executor (replaced by runtime-tuning)
# - inserts the runtime-tuning host plugin
# - overrides all shipped agent presets to tune compaction-basic; every other
#   preset row is copied verbatim from the installed dsh-web-app presets.
- id: llm-retry
  disabled: true

- insert:
    - id: runtime-tuning
      name: dsh-runtime-tuning
      config:
        enabled: true
        # Fixed retry interval and hard retry budget for every real model failure.
        delayMs: 5000
        maxRetries: 1000
        # Append explicit retention requirements to the compaction summary prompt.
        enhanceCompactionPrompt: true
        # Summaries use the same route but the lowest supported reasoning effort;
        # set "inherit" to keep the route/provider default effort.
        summaryReasoning: lowest
`

const presetNames = ['standard', 'chat', 'ptc', 'minimal', 'cordis']
const chunks = [header.trimEnd()]
for (const preset of presetNames) {
  const file = path.join(appPresetsDir, preset + '.patch.yml')
  const text = fs.readFileSync(file, 'utf8')
  chunks.push(`# --- preset-${preset} (verbatim shipped plugins + tuned compaction-basic) ---\n${overrideFromPreset(preset, text)}`)
}
fs.writeFileSync(out, chunks.join('\n\n') + '\n')
console.log('wrote', out, fs.statSync(out).size, 'bytes')
