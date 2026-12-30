# Composed config excerpt for DSH 0.4.0-rc.2

Generated on 2026-12-30 from a temporary `web` profile template with the local
`dsh-runtime-tuning` link added:

```sh
DSH_HOME=/tmp/dsh-verify-web-home dsh --profile verify --dump-config
```

The composition reported no patch errors. It contains five preset compaction
blocks with `headroomTokens: 20192` and one top-level disabled base row.

## `llm-retry` disabled and `runtime-tuning` inserted

```yaml
# == @deepseek-ai/dsh-base, patched by dsh-runtime-tuning
- id: llm-retry
  name: '@deepseek-ai/dsh-llm-retry'
  disabled: true
```

```yaml
# == dsh-runtime-tuning
- id: runtime-tuning
  name: dsh-runtime-tuning
  config:
    enabled: true
    delayMs: 5000
    maxRetries: 1000
    enhanceCompactionPrompt: true
    summaryReasoning: lowest
```

## Preset compaction policy (one of the five identical blocks)

```yaml
      - id: compaction
        name: cordis:group
        group: true
        isolate:
          compaction: true
          toolResultPruner: true
        config:
          - id: compaction-basic
            name: '@deepseek-ai/dsh-compaction-basic'
            config:
              thresholdRatio: 0.95
              headroomTokens: 20192
              maxTokens: 10000
              retainTail: true
              retainRatio: 0.16
              maxOverflowRetries: 2
              modelPolicies:
                - provider: opencode-go
                  model: deepseek-v4.1-flash
                  thresholdRatio: 0.8
                  headroomTokens: 449536
                  maxTokens: 65536
                  retainTail: true
                  retainRatio: 0.16
                  maxOverflowRetries: 1
```

## Resolved policy values

Validated with the installed `dsh-compaction-basic` config resolver:

| Route | Window | Reserved | Trigger | Retain | Summary max | Min summary |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `a3/gpt-6.3-astra` | 271000 | 12000 | 250808 | 41440 | 10000 | 10000 |
| `bigfish/deepseek-v4.1-flash` | 272000 | 12000 | 251808 | 41600 | 10000 | 10000 |
| `opencode-go/deepseek-v4.1-flash` | 1000000 | 384000 | 550464 | 98560 | 65536 | 16384 |
