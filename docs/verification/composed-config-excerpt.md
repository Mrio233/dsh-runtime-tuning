# Composed desktop profile excerpt (from dsh --dump-config)

## llm-retry disabled by runtime-tuning bundle
# == @deepseek-ai/dsh-base, patched by dsh-runtime-tuning
- id: llm-retry
  name: '@deepseek-ai/dsh-llm-retry'
  disabled: true


## subagent
# == @deepseek-ai/dsh-base, patched by /tmp/dsh-verify-home/profiles/verify/cordis.patch.yml
- id: subagent
  name: '@deepseek-ai/dsh-subagent'
  config:
    maxActiveSubagents: 100


## subagent-model-selection-settings
# == @deepseek-ai/dsh-web-app, patched by /tmp/dsh-verify-home/profiles/verify/cordis.patch.yml
- id: subagent-model-selection-settings
  name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
  config:
    enabled: false
    allowedModels: []


## compaction-basic (first preset occurrence; all five presets identical)
          - id: compaction-basic
            name: '@deepseek-ai/dsh-compaction-basic'
            config:
              thresholdRatio: 0.95
              headroomTokens: 8192
              maxTokens: 10000
              retainRatio: 0.16
              compactionRetries: 2
              maxOverflowRetries: 2
              modelPolicies:
                - provider: opencode-go
                  model: deepseek-v4.1-flash
                  thresholdRatio: 0.8
                  headroomTokens: 65536
                  maxTokens: 65536
                  retainRatio: 0.16
                  compactionRetries: 1
                  maxOverflowRetries: 1


## runtime-tuning row
# == dsh-runtime-tuning
- id: runtime-tuning
  name: dsh-runtime-tuning
  config:
    enabled: true
    delayMs: 5000
    maxRetries: 1000
    enhanceCompactionPrompt: true
    summaryReasoning: lowest


## llm-pi-ai providers (effective)
gpt: gpt-6.1-sol(272000/12000), gpt-6.2-astra(272000/12000), gpt-6.2-sol(272000/12000), gpt-6.3-astra(272000/12000)
pojia: deepseek-v4.1-flash(272000/12000)
pojia-codex: gpt-6.1-sol(272000/12000)
opencode-go: deepseek-v4.1-flash(1000000/384000)
a3: gpt-6.3-astra(271000/12000)
