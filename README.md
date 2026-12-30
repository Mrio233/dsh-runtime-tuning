# dsh-runtime-tuning

A DeepSeek Harness (DSH) Host plugin/configuration bundle for DSH 0.4.0-rc.2 that unifies **model-request retries**, **compaction policy**, and **subagent defaults**.

## Installation

In DSH **Plugins**, choose **Add plugin** and enter `https://github.com/Mrio233/dsh-runtime-tuning` (or `github:Mrio233/dsh-runtime-tuning`), then enable `dsh-runtime-tuning`.

Or use the release tarball:

```text
https://github.com/Mrio233/dsh-runtime-tuning/releases/download/v0.1.1/dsh-runtime-tuning-0.1.1.tgz
```

Local development: `dsh plugin --profile desktop add link:/path/to/dsh-runtime-tuning`.

Companion provider-cap plugin: [dsh-provider-model-limits](https://github.com/Mrio233/dsh-provider-model-limits) (writes the 272K / 12000 caps for matched Sub2API/NewAPI providers; this bundle handles compaction policy and universal retries).

## What it does

1. **Fixed retries for every real model-request failure**: one retry every 5 seconds, at most 1000 retries (1001 total attempts), with no exponential backoff, no jitter, no `retryPolicy` branch, and no `retryableCodes` whitelist.
   - Agent-loop requests (main sessions, subagents, agent-team members) retry from `agent/request-finish`; each retry appends the stock `llm/retry` / `llm/retry-started` events. Successful attempts and `max-tokens` cuts are delegated untouched so `compaction-basic` can still resend its own recoveries.
   - Direct requests (compaction summaries, session titles, auto-review, timeline reports) retry inside `llm/stream`; each attempt is buffered so failed partial output never leaks into the next attempt.
   - Covers HTTP 4xx/5xx, concurrency/rate limits, network drops, connection resets, timeouts, empty responses, abnormal stream termination, server errors, non-standard error bodies, unknown codes, `upstream_error`, `gateway_concurrency_limit`, `PI_AI_ERROR`, and protocol-level errors surfaced from HTTP 200 streams (error finish chunks or adapter exceptions).
   - **Never scans normal output**: only structured outcomes trigger retries (thrown adapter exceptions, `finish.reason.kind === 'error' | 'aborted'`, or a stream ending without a terminal finish). Error words in reply text, code blocks, Markdown or JSON examples never trigger a retry.
   - Manual stop/session cancel aborts waits immediately; plugin disposal/app exit cancels via lifetime signals.
   - Recovery-owned terminal cases: `CONTEXT_WINDOW_EXCEEDED` and `IMAGE_OFFLOAD_REQUIRED` are first offered to `compaction-basic` / `image-offload`; when those decline, the unchanged over-limit request is not blindly retried. `NO_ADAPTER` is a missing local route, not a provider failure. All other failures retry.
   - The stock `dsh-llm-retry` is disabled by this bundle's patch (its normal mode is whitelist-based and its always mode is unbounded exponential backoff). `llm-pi-ai` already passes `maxRetries: 0` to pi-ai; the native DeepSeek adapter has no internal model retry.

2. **272K cap only for matched Sub2API/NewAPI providers, with ~256K early compaction**:
   - `dsh-provider-model-limits` still rewrites only matched providers (`gpt`, `pojia`, `pojia-codex`, `a3`, ...); `opencode-go` and other unmatched channels keep their own windows and output limits.
   - Matched models: `contextWindow <= 272000`, `maxTokens: 12000`.
   - This bundle overrides `compaction-basic` inside all five shipped presets (standard/chat/ptc/minimal/cordis):
     - `thresholdRatio: 0.95`, `headroomTokens: 20192`, summary `maxTokens: 10000`, `retainTail: true`, `retainRatio: 0.16`, `maxOverflowRetries: 2`.
     - DSH 0.4 no longer subtracts the request output cap from the pressure trigger, so `headroomTokens` carries the old 12,000-token output reservation plus the 8,192-token safety margin. 272000 window → trigger `min(272000*0.95, 272000-20192) = 251808` tokens (~252K); 271000 window → `250808`.
     - Keeps the newest 16% (~41,600 tokens on 272K) verbatim; summary output is capped at 10,000 tokens; summary prompt + output stay under 272K (~220K normal, ~270K worst-case overflow recovery); post-compaction total is ~52K.
     - A `llm/stream` transform augments the `purpose: 'compaction'` instruction with retention requirements: current goal/user constraints, key decisions, tool results and verified facts, completed work, execution progress, next steps, merging earlier summaries. Only the final instruction changes, keeping the prefix cache.
     - Summaries keep the conversation route/provider/model but use the lowest supported reasoning effort by default (prefer `off`, else the first effort) so hidden reasoning cannot consume the summary budget; set `summaryReasoning: inherit` to keep the provider default.
     - `opencode-go/deepseek-v4.1-flash` retains its original compaction policy via `modelPolicies` (`thresholdRatio: 0.8`, `headroomTokens: 449536`, `maxTokens: 65536`, `retainTail: true`, `retainRatio: 0.16`), keeping its 550,464-token trigger instead of the 252K trigger.

3. **Subagents**:
   - `subagent.maxActiveSubagents: 100` (shared per root agent tree; main session, all subagents and agent-team members share the pool).
   - `subagent-model-selection-settings` leaves `defaultModel` unset (= same as parent) and keeps `enabled: false`; children inherit the parent's current provider/model/route/reasoningEffort/maxTokens by default.
   - DSH semantics: with `enabled: false`, an explicit route is limited to the parent route. To let an Agent choose other models during delegation, enable `subagent-model-selection-settings` in settings and allowlist routes in `allowedModels` (an explicit user opt-in; off by default).
   - Verified: three default children (no route fields) sent headers identical to the parent session (`opencode-go / deepseek-v4.1-flash / high / 384000`).

## Configuration

Profile `cordis.patch.yml`: set `subagent.maxActiveSubagents: 100`; optionally pin `subagent-model-selection-settings: { enabled: false, allowedModels: [] }` to make inheritance explicit. The `runtime-tuning` row and preset overrides come from this bundle's `cordis.patch.yml`:

```yaml
- id: runtime-tuning
  name: dsh-runtime-tuning
  config:
    enabled: true
    delayMs: 5000
    maxRetries: 1000
    enhanceCompactionPrompt: true
    summaryReasoning: lowest # or inherit
```

Do not disable only `runtime-tuning` while leaving `llm-retry` disabled; both are managed by the same bundle patch.

## Verification

`cd dsh-runtime-tuning && npm test` covers fixed 5s/1000-attempt retries, unknown codes, `upstream_error`, `gateway_concurrency_limit`, `PI_AI_ERROR`, HTTP statuses, empty responses, truncated streams, HTTP 200 protocol errors, normal text non-retrigger, cancellation/disposal, summary retention instructions, summary reasoning selection, `llm/retry` event order, and recovery-owned terminal cases. See `VERIFY.md` for live verification steps.

On DSH 0.4.0-rc.2, the bundle was also verified live: `include:runtime-tuning` active, `include:llm-retry` disabled, all five preset overrides composed, and a real headless run retried a failing agent request twice (`llm/retry` at 5s intervals) while a concurrent session-title direct request retried through `llm/stream`.

## Known boundaries

- Direct calls are identified by `options.purpose`; every DSH 0.4.0-rc.2 direct caller (compaction, session-title, auto-review, timeline-report, translation) sets one.
- Preset overrides copy the complete DSH 0.4.0-rc.2 preset plugin lists; regenerate `cordis.patch.yml` after a DSH upgrade (see `scripts/build-patch.mjs`).
- The actual trigger is 251,808 tokens (~252K, not exactly 256K): `headroomTokens: 20192` carries the 12K output reservation plus 8K safety margin. Raising or lowering it changes the trigger one-for-one and must preserve enough room for `minSummaryTokens`.
- Do not set `agentOptions`/`defaultModel`, and do not enable `subagent-model-selection-settings` unless agents should be allowed to select other models.
- Existing sessions keep the preset revision they started with; restart or a new session picks up the new compaction policy.
- CJK token estimation can undercount; the retained 8,192-token safety margin covers ordinary cases, and an extreme oversized CJK input may need one overflow-recovery pass. If a single message alone exceeds 272K, or actual tokens far exceed the estimate so the overflow-recovery summary prompt itself still overflows, DSH fails closed (summary fails, original error is preserved) instead of retrying the unchanged over-limit request forever.
- Editing an agent preset in the Web UI writes profile override rows that may replace this bundle's preset overrides. After such an edit, confirm `compaction-basic` still uses 0.95 / 20192 / 10000 / `retainTail: true` / 0.16, or remove the profile override and regenerate this bundle's patch.
- Summaries default to the lowest reasoning effort; `summaryReasoning: inherit` may squeeze the summary output budget on high-reasoning models.
- Retries still respect DSH per-stream idle timeouts and session cancellation.
