# DSH rc.4 compaction & early-compaction audit (task-4)

Auditor: compaction-auditor. Read-only audit of installed DSH 0.3.0-rc.4. No profile/config/plugin files were modified.
Path shorthand:
- `APP` = `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai`
- `PROFILE` = `/Users/mrio/.dsh/profiles/desktop`
- `PML` = `/Users/mrio/task/project/dsh-provider-model-limits` (local link `dsh-provider-model-limits`)
- Session-log evidence is metadata only (event type/counts/usage); no message content was inspected or reproduced.

## 1. Executive conclusions

1. **compaction-basic is NOT actually disabled.** `APP/dsh-web-app/cordis.patch.yml:671-678` disables the root-plane `compaction-basic`, `command-compact`, `tool-result-pruner` rows, but every shipped preset re-mounts them in an isolated `compaction` group: `APP/dsh-web-app/presets/ptc.patch.yml:69-85`, `standard.patch.yml:69-85`, `cordis.patch.yml:69-81`, and chat/minimal at `chat.patch.yml:35-41`, `minimal.patch.yml:27-33` (chat/minimal have compaction-basic + command-compact, no pruner).
2. **Effective default preset is PTC** (`PROFILE/cordis.patch.yml:190-194`, `selectedDefault: ptc`; shipped default `standard` at `APP/dsh-web-app/cordis.patch.yml:711-714`). Main agents and children inherit the preset, so all current sessions mount compaction-basic + pruner.
3. **Live evidence**: main session `session-1b54da9f-8be6-4c71-9f66-a465574b5f1b` (origin main, preset ptc, opencode-go/deepseek-v4.1-flash, `request/context.contextWindow=1000000`) contains 32 `compaction/prune`+`tool/result` replace pairs at seq 2227-2290 (prune alone skipped summary at that pre-step), and one full bracket at seq 3139-3142: `compaction/start` (turn 4) -> `compaction/summary` with provider opencode-go, model deepseek-v4.1-flash, maxTokens 65536, shadowed 440 nodes / 345,247 tokens -> replacement `user/message` replace seq 11..2061 -> `compaction/end`; summary usage was cacheRead 437,888 + input 227 + output 6,785 = 444,900; next assistant prompt at seq 3148 was input 118,059 + cacheRead 26,496 = 144,555. Max assistant usage was 550,830, matching the default opencode-go threshold 550,464 (see §3).
4. **Default trigger on the capped 272K/32K routes is ~174K, not 256K**: `floor(min(272000*0.8, 272000-32000-65536)) = 174,464`. The trigger is computed at runtime from the route's `contextWindow` and request output reservation, so any per-provider cap written by `dsh-provider-model-limits` automatically makes compaction trigger at the capped model's threshold; uncapped opencode-go keeps its own formula (550,464 observed).
5. **Literal 256K trigger is impossible with the current 272K window and 32K output cap**: max prompt budget is 272,000 - 32,000 = 240,000. To trigger at 256,000 you must lower the model request output cap to <=16,000 (currently `maxTokens: 32000` in `PROFILE/cordis.patch.yml:61-155` / llm-pi-ai) and accept prompt+max-output = 272,000 exactly (zero slack). Note compaction-basic's `maxTokens` is the SUMMARY output cap, not the request output reservation (see §3/§5).
6. **Default summary is unsafe on capped models**: default summary `maxTokens` = headroomTokens = 65,536 (`APP/dsh-compaction-basic/src/config.ts:75-76`), which exceeds the model maxTokens 32,000; DSH does not clamp explicit maxTokens (`APP/dsh-llm-pi-ai/src/adapter.ts:521-526`, `APP/dsh-llm/src/index.ts:911-912`). Provider may reject or clamp; summary failure is fail-closed.
7. **Summary request prompt**: system head (surface node 0) + header tool schemas + shadowed region only + fixed COMPACTION_INSTRUCTION as final user message (`APP/dsh-compaction-basic/src/region.ts:550-569`, `summarizer.ts:35-49,121-139`). It is a direct `ctx.llm.stream` (purpose 'compaction'), not an Agent turn, so it is never compacted and does not inherit session reasoningEffort; gpt/pojia/pojia-codex/a3 profiles set `reasoning: high`, so hidden reasoning can consume the summary output cap (`APP/dsh-llm/src/index.ts:914-934`; `APP/dsh-llm-pi-ai/src/adapter.ts:418-438`).
8. **Summary can overflow** (`APP/dsh-compaction-basic/README.md:238`): condition approx `(T - retainedTail) + instruction + summaryMaxTokens > W_summary`; worst in overflow recovery (retainTokens=0 keeps only the last node, `index.ts:333-337`, `region.ts:118-156`) and when a huge new user message is appended after the pre-step measurement. Only a larger-window summarizer, a guard that truncates/splits/clamps, or safe headroom avoids this.
9. **Retention instruction is weaker than the user's target**: it asks for progress/key decisions, context/constraints/preferences, next steps, critical data/examples/references, merge earlier summary, output-only; it does not explicitly require tool-call results/commands/paths, completed content, detailed execution progress, exact user instructions, or a hard size budget (`summarizer.ts:35-49`).
10. **No new code is needed for threshold-only-on-capped providers** (config-only via preset overrides + existing model caps); **new code IS needed** for a strengthened retention prompt, and for a hard non-overflow guarantee in worst-case recovery if summaries stay on the capped provider. Config-only mitigation for summary overflow is routing summaries to the uncapped opencode-go (1M) via `summarizationProvider/Model`.

## 2. Why compaction-basic looks disabled: bundle -> composition -> preset -> profile

- **dsh-base bundle** mounts root-plane `token-meter` (`APP/dsh-base/cordis.patch.yml:373-374`), `compaction-basic` (`376-377`), `command-compact` (`381-382`), `spill-policy` (`444-447`, `maxInlineTokens: 12500`), `session-checkpoint-policy` (`450-451`), `tool-result-pruner` (`455-460`, 8192/4096/1024), `image-offload` (`464-465`).
- **dsh-web-app bundle** (applied after dsh-base) disables the root compaction rows at `APP/dsh-web-app/cordis.patch.yml:671-678`. Comment at 664-669: token meter owns process-wide projection units and stays host-plane; only the backend moves to presets.
- **Each web preset** declares `@deepseek-ai/dsh-agent-preset` with a child `compaction` group (`group: true`, `isolate: { compaction: true, toolResultPruner: true }`) containing compaction-basic, command-compact and (except chat/minimal) tool-result-pruner. Active preset = PTC (`PROFILE/cordis.patch.yml:190-194`).
- **Preset lifecycle**: each declaration creates one registry-owned scope and ONE shared revision tree (agents are parented to it; children inherit the parent's exact revision) — `APP/dsh-agent-preset-registry/README.md`; `src/index.ts:145-164,275-354`; `src/mount.ts:26-36,204-216`. Multiple agents of one preset share one compaction-basic instance; events carry the specific agent/session (`APP/dsh-compaction-basic/src/index.ts:191-284`).
- **Profile**: no user override of any `preset-*` row and no compaction config; `PROFILE/cordis.patch.yml` only sets `subagent.maxActiveSubagents: 20` (line 7), default model (30-35), llm-pi-ai providers (41-157), permission, preset registry (190-194), etc. `PROFILE/package.json:6-17` bundles do not include anything that overrides compaction (checked experimental/channel-balance bundles).
- **Changing compaction config** therefore requires overriding the preset declarations (row id `preset-<id>`): a patch replaces the row's whole `config`, never deep-merges (`dsh-doc references/composition-reference.md:10`; `compositions.md:49-61`). The Profile patch is applied after bundles, and patch reload is live (`PROFILE/package.json:19` `patchReload: live`), but existing Agents keep their current preset revision; new agents/sessions (or restart) get the override (`compositions.md:69`; registry README). Alternatively install a local bundle that carries the five preset overrides.
- **Do not re-enable the host-plane compaction-basic row**: preset instances already exist; a second host instance would register duplicate pressure/overflow listeners in another realm and risks double compaction/busy conflicts. Override preset children instead.
- Note: `dsh-provider-model-limits` (`PML/index.js:186-245`) only writes `contextWindow`/`maxTokens` into llm-pi-ai model settings via `ctx.settings.mutate`; it never touches compaction config. Its `headroomTokens` option only clamps `maxTokens` (`PML/src/limits.js:100-131`) and has no effect on compaction thresholds. State: `PROFILE/.dsh-provider-model-limits/state.json` classifies gpt/pojia/pojia-codex as sub2api, a3 as newapi, skips builtin opencode-go.

## 3. Trigger formula, schema, defaults, and per-route numbers

Source: `APP/dsh-compaction-basic/src/config.ts:19-23` defaults; `:68-110` resolveConfig; `:118-139` exact-target merge; `:153-217` resolveCompactSpec; `APP/dsh-compaction-basic/src/index.ts:140-152` Config schema.

Formula (W=contextWindow, O=reservedCompletionTokens = header.config.maxTokens ?? adapter defaultMaxTokens ?? 0, B=headroomTokens):
- `messageBudget = W - O`
- `pressureBudget = W - O - B` (must be > 0, else TargetPressureConfigError)
- `thresholdTokens = floor(min(W * thresholdRatio, W - O - B))`
- `retainTokens = floor((W - O) * retainRatio)` (or explicit retainTokens; must be < threshold)

Config schema/defaults (`BasicCompactionConfig`): `thresholdRatio` (0,1] default 0.8; `headroomTokens` >=0 int default 65536; `retainRatio` (0, thresholdRatio) default 0.16 (mutually exclusive with `retainTokens`); `retainTokens` >=0 int; `summarizationProvider`/`summarizationModel` string pair (both set, empty pair allowed; default ''); `maxTokens` positive int default = headroomTokens (SUMMARY output cap, not request cap); `compactionRetries` >=0 int default 1; `maxOverflowRetries` >=0 int default 1; `modelPolicies` exact {provider, model, ...policy} overrides, no duplicates; `auto` bool default true. Unknown keys, invalid ints/ratios, retain>=threshold, retainRatio>=thresholdRatio rejected at load (`config.ts:68-110,277-337,358-361`).

Request output reservation O comes from `APP/dsh-llm/src/index.ts:911-912`: if the caller/proposed config omits maxTokens, adapter `defaultMaxTokens` is materialized into the logged header. For llm-pi-ai, `defaultMaxTokens` is set only when the model entry in the profile names `maxTokens` (`APP/dsh-llm-pi-ai/src/catalog.ts:1066`, `adapter.ts:426-438`); all current profile models do (32000; opencode-go 384000). `request/context.contextWindow` is logged from `APP/dsh-agent-loop/src/agent.ts:691-705`, so session logs confirm the cap (gpt sessions: 272000; a3: 271000; opencode-go: 1000000).

Computed table (current config):

| route | W | O | default T (ratio .8, B 65536) | lead plan ratio .95, B 0, O 32000 | lead plan ratio .95, B 0, O 16000 | ratio .9/B 8192, O 32000 | ratio .95/B 8192, O 16000 |
|---|---:|---:|---:|---:|---:|---:|---:|
| gpt/pojia/pojia-codex (272K) | 272000 | 32000 | 174464 | 240000 | 256000 | 231808 | 247808 |
| a3 (271K) | 271000 | 32000 | 173464 | 239000 | 255000 | 230808 | 246808 |
| opencode-go (pinned .8/65536/65536) | 1000000 | 384000 | 550464 | 550464 | 550464 | 550464 | 550464 |

Worst-case request prompt+max_output for the 272K cases: default 206,464; ratio .95/O32000 272,000; ratio .95/O16000 272,000; ratio .9/B8192/O32000 263,808; ratio .95/B8192/O16000 263,808.

Important: in lead's planned config, `maxTokens: 16384` is the summary cap, NOT O. Unless the model maxTokens is lowered to 16000, O stays 32000 and threshold is 240,000 (with B=0), not 256,000. Lowering O requires `PROFILE/cordis.patch.yml` llm-pi-ai model `maxTokens` edits or `PML` config `maxTokens: 16000` (which writes matched providers' model maxTokens; opencode-go skipped; disabling PML does not restore limits — `PML/README.md` Limitations). If O=16000, summary `maxTokens: 16384` exceeds model maxTokens 16000; set summary cap <=16000 (e.g. 12000/16000).

## 4. Auto-compaction wiring & behavior

- Registered by BasicCompactionEngine constructor when `auto` true (`config.ts:108`, `index.ts:167,181-285`).
- **Step pressure** (`agent/pre-step` waterfall, `index.ts:191-228`): runs before `step/start` and before new messages are admitted (`APP/dsh-agent-loop/src/agent.ts:286-312,332-357,423-461`). Measures with `agent.session.requestHeader()`; target policy from header provider/model; checks `resolveModelInfo(...).context.contextWindow`; `compactPressure`; failure is logged as warning and the turn continues (`index.ts:219-226`), except model-switch path throws `MODEL_SWITCH_COMPACTION_FAILED` (`index.ts:196-214`).
- **Model switch** (`index.ts:64-73,196-214`): detects selection diff from previous header at pre-step, compresses history against destination capacity at `agent/pre-step` while previous route still owns the answered route; config `auto:false` disables.
- **Context-overflow recovery** (`agent/request-error` waterfall, `index.ts:240-284`): only on canonical `CONTEXT_WINDOW_EXCEEDED`; pruner first, then `selectCompactableRange(..., 0)`, compact, and retry; bounded by `maxOverflowRetries` per agent (reset on assistant message/idle).
- **compactPressure** (`index.ts:346-401`): measures; resolve spec; if `measurement.totalTokens < threshold` return; if pruner exists, prune and re-measure (prune may drop below threshold and skip summary — observed live); otherwise loop up to `compactionRetries+1`, selecting range with `retainTokens`, compacting, re-measuring until below threshold or throwing.
- **Retention selection** (`region.ts:118-156`): starts at first non-system surface node; walks tail backward accumulating `pricedNodes[i].tokens` until >= `retainTokens`; keeps at least that tail, snaps back to a tool-pair-balanced boundary; never includes surface node 0 system message; null when no safe range. Node `tokens` are heuristic except image/file route pricing (`APP/dsh-token-meter/src/route-pricing.ts:32-75`) — CJK under-pricing caveat §11.
- **Summary request & insertion** (`region.ts:367-434,477-528,550-569`; `summarizer.ts:103-171`): see §5.
- **Locking**: one log-recorded `compaction/start`..`compaction/end` bracket, busy if unmatched; model-switch/pressure automatic brackets require open turn, manual uses standalone turn:null (`region.ts:174-277,309-335`, `APP/dsh-compaction/src/index.ts`).
- **Shrink check**: framed checkpoint heuristic tokens must be strictly less than shadowed range route tokens, else `summary is not smaller than the shadowed content` (`region.ts:392-434`). Does not guarantee complete next request shrank (README known limitations).
- **Shrink/recompaction**: after checkpoint, measurement re-run; if still >= threshold and retries remain, another range is selected (earlier summary is included and instruction says merge).
- **No-op conditions**: no request header / no routed target (`index.ts:327-328`); auto false; whole conversation one indivisible unit or no safe balanced range (`region.ts:118-156`); first request before any header; summary failure (surface preserved; pruning may already have landed).
- **`/compact`** (`APP/dsh-command-compact/src/index.ts:60-80`; `APP/dsh-compaction-basic/src/index.ts:437-489`): manual idle-session compaction with retainTokens 0 (retains last node), requires idle agent, reports shadowed item count and token estimate; rejects while turn open; `compactionRetries`/`maxOverflowRetries` do not apply; still uses same summarizer and can overflow.

## 5. Summary request mechanics, prompt, insertion, overflow, failure

### Target route (`index.ts:90-103,300-310`; `summarizer.ts:111-119`)
1. `summarizationProvider` + `summarizationModel` if both non-empty (per target `modelPolicies` override wins over global).
2. Else answered route: provider/model recorded on the latest assistant message (projection, `answered-route.ts`).
3. Else latest request header route.
4. Else AgentOptions provider/model.
A newly selected model is not used for summary until it has answered; on model switch, the previous answering model writes the summary. Configuring a different summary model forfeits KV prefix cache reuse (summarizer README model-experience).

### Request envelope (`summarizer.ts:103-158`)
- `ctx.llm.stream({ provider, model, messages, toolHistory: agent.session.toolHistory(), tools: input.tools (header.tools), maxTokens: config.maxTokens, sessionId, purpose: 'compaction', signal })`.
- `maxTokens` = resolved policy `maxTokens` (default headroomTokens 65536); logged in `compaction/summary` (`region.ts:497-511`). No reasoningEffort forwarded. No compaction-specific timeout; direct stream relies on turn/command abort signal, pi-ai stream idle watchdog default 300,000 ms (`APP/dsh-llm-pi-ai/src/config.ts:51,397-399`; profile sets none), and provider `timeoutMs` (profile sets none).
- Retry: direct `ctx.llm.stream` is single-attempt; `dsh-llm-retry` only recovers Agent steps via `agent/request-error` (`APP/dsh-llm-retry/README.md:32,72`); pi-ai SDK `maxRetries: 0` (`adapter.ts:170-171`). `compactionRetries` loop only applies after a successful compaction still above threshold; `maxOverflowRetries` only counts successful surface reductions; `compaction/summary-error` waterfall is used for e.g. image-budget recovery (`APP/dsh-compaction-image-offload` README; `region.ts:402-415`).

### Prompt/context built (`region.ts:550-569`; `summarizer.ts:28-53`)
- `messages = [system head from surface node 0 (if system/message), ...shadowed region messages in surface order, final user instruction]`; tools = `session.requestHeader().tools`. Retained tail is NOT included. This makes the prefix match the last routed request byte-for-byte (KV cache reuse) up to the trailing instruction.
- Final instruction (`summarizer.ts:35-49`):
```
You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.

- Output only the checkpoint text: do not call any tool.
- If the conversation contains an earlier <compacted-summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.
```
- Retained-tail verbatim context is governed by `retainRatio`/`retainTokens`, not the summary prompt. Retention prompt currently lacks explicit requirements for tool call results/commands/file paths/errors, completed deliverables, execution progress checklist, exact goal/constraints/user instructions, what failed/was rejected, and a hard length budget.

### Insertion (`region.ts:392-434,477-528`; `summarizer.ts:165-171`; `APP/dsh-compaction/src/checkpoint.ts`)
- Log: `compaction/start` -> `compaction/summary` (log-only, includes summary content, rawOutput, shadowed range/seqs/tokenCount, provider, model, maxTokens, usage) -> `user/message` replacement with `surfaceOp: {op:'replace', startSeq, endSeq}` and `sourceEventSeqs` -> `compaction/end`.
- Message content: `CHECKPOINT_PREAMBLE + two newlines + <compacted-summary>` + summary text blocks + `</compacted-summary>`. Preamble: treat as established background, continue directly, do not acknowledge checkpoint (`summarizer.ts:52-53`).
- Source kind `compact-checkpoint` with compactionId/sourceCommandId (`checkpoint.ts:18-41`), enabling clients/replay to recognize checkpoints. Shadowed events stay in raw log; derived surface replaces them in place; system head remains.

### Can the summary request itself overflow? YES.
- Prompt ≈ `S + shadowed + instruction`, where S = system + tool schemas; since shadowed ≈ T - retainedTail, summary prompt ≈ T - retainedTail + instruction (S cancels).
- Fails if `prompt + maxTokens > W_summary` (provider rejection), or if `maxTokens > model maxTokens` (possible provider rejection; DSH does not clamp), or output truncates at `maxTokens` (finish `max-tokens` -> fail-closed `MAX_TOKENS`, `summarizer.ts:174-188`).
- Normal pressure: with safe T=248K, retain≈41K (heuristic), summary prompt ≈ 207K + instr, +16K cap ≈ 224K < 272K. With T=256K, prompt ≈ 215K + 16K ≈ 232K < 272K (lead's 251K estimate conservative). With default 65,536 cap and T=256K: ≈ 215K+65.5K ≈ 281K > 272K -> overflow. With default T=174K and 65,536: ≈ 136K+65.5K ≈ 201K <272K (fits, but maxTokens 65536 > model max 32000 risk).
- Overflow recovery: retainTokens=0 keeps last surface node; if old history is near 256K and last node is small, prompt ≈ 256K + instr + summary cap -> >272K with even a 16K cap. Huge new user message appended after pre-step can trigger this: pre-step saw <threshold, request overflows, recovery summarizes old history ~threshold size. This is the residual worst case.
- Overflow recovery on a capped route where summary also targets a capped route can therefore fail; summary failure preserves original request error (`index.ts:270-276`).
- `README.md:238` explicitly documents: 'A summary request is not split — when the summarizing model cannot hold the selected range plus the instruction ... the summary request fails and no checkpoint is written; configure a larger summarizationModel.'

### Failure handling
- pre-step pressure: caught, `logger.warn('step compaction failed: ...; continuing the turn')` (`index.ts:219-226`); the turn proceeds and may overflow on the next request.
- model switch: wrapped as `MODEL_SWITCH_COMPACTION_FAILED`, previous route preserved (`index.ts:204-213`).
- overflow recovery: if no durable surface progress, warn and preserve original request error (`index.ts:256-276`); if prune landed durable reduction, retry is allowed (`index.ts:262-269`).
- `/compact`: `ManualCompactionError` codes busy/cancelled/changed/summary/commit/persistence mapped to user text (`APP/dsh-command-compact/src/index.ts:25-57`).

## 6. Other plugins & auxiliary calls

- **tool-result-pruner**: per-preset only in ptc/standard/cordis (`thresholdChars 8192, headChars 4096, tailChars 1024`); trims any current-surface `tool/result` text > threshold to head + marker + tail; logs `compaction/prune` + replacement `tool/result` (`APP/dsh-compaction-tool-result-pruner/src/index.ts:136-182`, config `config.ts:10-14`). Runs only inside compactPressure after threshold crossed (before range selection) and on overflow recovery (`index.ts:333,376-379`), so it can avoid a summary (observed 32 prunes without summary at pre-step before the 550K compaction). It prunes both old and recent tool results. Keep it in overrides; chat/minimal currently lack it, so adding it there changes parity.
- **spill-local/spill-policy**: host-plane; `maxInlineTokens: 12500` (`APP/dsh-base/cordis.patch.yml:441-447`); oversized accepted tool results keep head/tail + path to full file (and image path notes), bounding each tool result before it enters surface (`APP/dsh-spill-policy/README.md`). Complements pruner; does not touch user/assistant messages.
- **image-offload**: host-plane active (`APP/dsh-base/cordis.patch.yml:462-465`); on `IMAGE_OFFLOAD_REQUIRED` replaces oldest images with placeholders and retries; also listens to `compaction/summary-error` to offload images in the shadowed summary input (`APP/dsh-compaction-image-offload/README.md`). Does not solve text/context overflow.
- **session-checkpoint-policy**: host-plane; flushes durable session before any `llm/stream` carrying sessionId (including compaction summary), before top-level tool dispatch, and at pre-step (`APP/dsh-session-checkpoint-policy/src/index.ts:63-82`). Durability only, no context reduction.
- **token-meter**: host-plane; single replay-aware meter; `measure(session, header?)` returns `totalTokens` = provider usage total (input+cacheRead+cacheWrite+output) when latest successful call's canonical header matches and usage >= heuristic anchor, else heuristic full estimate (tools + surface, 4 chars/token; images/files route-priced); surface deltas heuristic (`APP/dsh-token-meter/src/index.ts:55-61,150-195`; `estimate.ts:13,73-103`; `route-pricing.ts`). Note total includes last response output tokens; next request prompt roughly tracks it.
- **Subagents**: inherit parent preset (`APP/dsh-subagent/src/child-agent.ts:131-136,187-196`); each subagent has own session/agent and shares the preset's compaction-basic instance; same threshold/retention/route policy applies; overflow retry budget is per-agent (`WeakMap<Agent,number>`, index.ts:158). A child created with an explicit other preset gets that preset's compaction config (all shipped presets have compaction-basic).
- **Title requests**: host `session-title-first-prompt-llm` (`APP/dsh-base/cordis.patch.yml:67-77`): direct `ctx.llm.stream`, `maxInputBytes: 4096`, `maxOutputTokens: 4096`, `timeoutMs: 60000`; not compacted, not agent retried; bounded, cannot approach 272K. Not a compaction concern.
- **Auto-review / PTC**: auto-review is an auxiliary direct LLM call (purpose 'auto-review') on the session request-header route; PTC runs tool programs (`run_code`) via tool dispatch, not extra LLM calls per se. Both are outside compaction; auto-review input is bounded by design (subagent-auditor task-5).

## 7. Profile-config availability and proposed snippets

Current profile has NO compaction config at all (root rows disabled; preset children use defaults). Nothing in `PROFILE/cordis.patch.yml` can affect compaction except by overriding preset rows. `PROFILE/.dsh-provider-model-limits/state.json` shows matched providers: gpt, pojia, pojia-codex (sub2api), a3 (newapi); opencode-go skipped as builtin.

### Option A (recommended safe, keep O=32000; no model maxTokens change): trigger ~232K
Per preset, replace the compaction-basic child config:
```yaml
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    thresholdRatio: 0.9
    headroomTokens: 8192
    maxTokens: 16384        # SUMMARY output cap; <= model maxTokens (32000); keep <=16000 if O lowered to 16000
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
```
Result: capped 272K/32K -> threshold 231,808, retain 38,400, worst prompt+output 263,808; normal summary prompt ~232K-38.4K+instr, +16K ~210K; overflow-recovery worst old history ~232K+16K ~248K <272K. opencode-go unchanged 550,464. This is the lowest-risk same-provider config; it compacts ~24K earlier than 256K but still leaves full 32K output capability.

### Option B (closer to 256K; requires lowering request output cap O)
1. Lower O to 16000: either set llm-pi-ai `maxTokens: 16000` on the capped models (gpt/pojia/pojia-codex/a3, `PROFILE/cordis.patch.yml:61-155`) or set `PML` config `maxTokens: 16000` (`PML/cordis.patch.yml:11`) and let the plugin rewrite model settings (opencode-go skipped; persists; disabling PML does not restore). Keep `headroomTokens` in PML consistent (e.g. 8192) for its clamp/docs; its value does not feed compaction.
2. Use ratio .95, headroomTokens 8192, maxTokens 16000: threshold = 247,808; prompt+output = 263,808; summary worst recovery ~247.8K+16K=263.8K <272K; normal summary ~207K+16K=223K. (With headroomTokens 0: threshold 256,000, zero slack, worst 272K exact; summary cap must be <=16000, e.g. 12000-16000; not recommended.)
3. If summary stays on same capped provider, note reasoning-high truncation risk and overflow-recovery worst case; test. Strongly consider setting `summarizationProvider: opencode-go`, `summarizationModel: deepseek-v4.1-flash` and `maxTokens: 32768` in capped modelPolicies (summary prompt up to ~272K + 32K <1M; no high reasoning; loses KV cache reuse).

### Option C (new local plugin/bundle; prompt + hard non-overflow + optional dynamic policy)
Same preset overrides as A/B, plus a host plugin (e.g. `dsh-compaction-guard`) that transforms the compaction request at `llm/stream` and guards maxTokens/route. Details §8-9.

### How to apply preset overrides
- Create/install a local bundle (e.g. `dsh-compaction-policy`) whose `cordis.patch.yml` contains five entries `- id: preset-ptc / preset-standard / preset-chat / preset-minimal / preset-cordis` with `name: '@deepseek-ai/dsh-agent-preset'` and full `config` copied from `APP/dsh-web-app/presets/<id>.patch.yml` (id, order, plugins) with only the compaction-basic row's config changed; or add those entries directly to `PROFILE/cordis.patch.yml` (it supports the same patch dialect; applied after bundles).
- Restate every field: whole config replacement. Preserve all child rows (tools, skills, delegation, pruner). chat/minimal lack pruner; if adding pruner to them, include the row + isolation group `toolResultPruner: true`.
- Install via plugin_manager (needs Full access/approval) if using a bundle; or edit profile patch with backup. Do not modify files inside app.asar (not persistent across upgrades).
- Existing agents keep old preset revision; verify in a NEW session (or restart app).

## 8. Strengthened retention prompt and non-overflow summary: new code needed?

### Trigger-only-on-capped: NO new code
The runtime formula already keys off each route's capped W/O. Config-only preset override + existing PML model caps is enough. (If you change O, it is still config: PML config or llm-pi-ai model maxTokens.) Caveat: global defaults also change uncapped routes' ratio (opencode-go 550K -> 608K with ratio .9/B 8192, or 587K with .95/B 8192); pin opencode-go as in snippet to preserve exact behavior. New unknown uncapped providers get the safe formula based on their own W/O, not the 272K cap.

### Strengthened retention prompt: YES, code needed (or hack)
- No config hook exists for COMPACTION_INSTRUCTION (`summarizer.ts:35-49`); `BasicCompactionEngine.summarize` is the sole subclass hook (`index.ts:300-310`), package root exports only `BasicCompactionEngine` (`lib/index.js:1083`; `summarizeWithLlm`/instruction are not exported).
- Recommended small code path: host plugin intercepting `llm/stream` for `purpose === 'compaction'` (see §9). Preserve prefix (only replace final instruction) so KV cache reuse remains. No preset override needed for the prompt transform itself, though preset overrides still needed for threshold config unless guard rewrites options.
- Alternative: custom compaction backend extending `BasicCompactionEngine` / implementing `CompactionEngine`, then override presets to mount it instead of compaction-basic; more code (must replicate target selection, summary call, lock/region logic or reuse internals) and harder upgrades.
- No-code hack (not recommended): append retention guidance to preset `persona` prefix or an agent-instructions/system prompt section; summarizer sees the system head, but it adds tokens to every conversation, dilutes agent behavior, and cannot guarantee checkpoint-only output.
- Draft stronger instruction (to replace/append in final user message; keeps output-only + merge-earlier-summary rules):
```
You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Preserve, in this priority order:
1. Current task goal and explicit user constraints/preferences (quote exact instructions when precision matters).
2. What is already completed, with concrete artifacts: file paths, commands run, outputs/exit results, PR/commit/branch names, generated files, and their status.
3. Key decisions and why they were made; alternatives tried and rejected; errors and how they were/are being resolved.
4. Tool call results that still matter: command outputs, test results, file contents/line ranges, URLs/API responses, and exact error messages; omit bulky raw output that is reproducible from paths.
5. Recent conversation context and open threads, including unresolved questions and pending approvals.
6. What remains to be done: a concrete ordered next-step checklist with owners/constraints.
7. Any critical data, examples, references, IDs, credential locations (never secret values), or environment facts needed to continue.

Rules:
- Be dense, structured, and concise; target <= 2,500 words (roughly 4,000 tokens). Do not pad or restate the obvious; no preamble.
- Output only the checkpoint text; do not call any tool or ask questions.
- If the conversation contains an earlier <compacted-summary> block, keep facts that are still true, correct superseded facts, and merge newer information instead of copying it forward.
- Do not claim work that was not done; mark uncertain items as unverified.
```
- Note: adding tokens to the final instruction slightly reduces summary headroom; the guard's maxTokens clamp should account for it.

### Hard non-overflow summary: config mitigation vs code
- Config-only mitigation: (a) safe trigger (232K-248K) + summary cap 16K; (b) route summaries for capped providers to opencode-go 1M via modelPolicies summarization fields (guarantees summary fits 1M; removes high-reasoning truncation risk; loses KV cache reuse; needs opencode-go). This covers realistic cases, not literally every theoretical input if summary stays on 272K.
- Code guarantee options: (i) guard clamps summary maxTokens against resolved model window/min(model maxTokens) and estimated prompt, and can reroute to a fallback larger-window summary route when input would overflow; (ii) guard truncates/compacts shadowed messages or implements chunked/map-reduce summarization (more complex, degrades retention); (iii) custom backend. A guard cannot make input+lots-of-output fit if shadowed prompt alone is near W, hence fallback route or input reduction is required for a hard guarantee.

## 9. Feasibility of purpose=compaction llm/stream transform (recursive re-entry)

Evidence this path works:
- `ctx.llm.stream(options)` goes through `ctx.waterfall(this, 'llm/stream', options, () => adapterStream(options, prepared))` (`APP/dsh-llm/src/index.ts:1165-1178`).
- Existing host plugins register global prepend listeners on `llm/stream` and inspect `options.purpose`/`options.sessionId`: `APP/dsh-session-title/src/index.ts:405-408` (`{ global: true, prepend: true }`); `APP/dsh-timeline/src/reports.ts:493-532` explicitly treats `purpose === 'compaction'` as a separate public purpose. So a host plugin sees compaction summary calls from preset agents.
- `next()` takes no replacement args (`APP/cordis/src/events.ts:299-316`), so to replace options you either mutate the non-frozen summary options object (summarizer builds a plain object, `summarizer.ts:129-139`) or recursively call `ctx.llm.stream(newOptions)` and return that iterable without calling `next()`.
- Recommended re-entry design:
  - Plugin: `inject: ['llm', 'tokenMeter']` (tokenMeter optional for estimate; can also use simple chars/4). Register `ctx.on('llm/stream', handler, { global: true, prepend: true })`.
  - `const transformed = new WeakSet<object>()` on messages array. Handler: if `options.purpose !== 'compaction'` or `transformed.has(options.messages)` -> `return next()`.
  - Clone: `newMessages = [...options.messages]`; find last user message whose text contains 'CONTEXT CHECKPOINT COMPACTION'; replace its text with stronger instruction; keep all earlier messages/tools byte-identical for prefix cache. If not found, optionally append a user instruction.
  - Resolve summary target: `const info = await ctx.llm.resolveModelInfo(options.provider, options.model, options.signal)`; `W = info.context?.contextWindow`; model max output = `info.defaultMaxTokens`; estimate prompt via `tokenMeter.estimateMessage` over messages + tools heuristic (or chars/4 + safety multiplier); `safeCap = min(options.maxTokens ?? cap, modelMaxOut ?? infinity, W - promptEstimate - margin)`; clamp >= e.g. 2048; if below floor or promptEstimate near W, reroute to configured fallback summary route (clear reasoningEffort; ensure tool schemas compatible) or log; set `reasoningEffort` to supported low/off if desired (check info.reasoning.efforts).
  - Build `cloned = { ...options, messages: newMessages, maxTokens: safeCap, ... }`, add newMessages to WeakSet, `return ctx.llm.stream(cloned)`.
  - Because outer `next()` is not called, downstream listeners run once on the inner re-entry (checkpoint flush etc.). Guard against two guard instances by sharing marker via symbol/global or avoiding double install.
  - Risks: compaction/summary event logs `maxTokens: config.maxTokens` (not guard-clamped value) and provider/model from summary target; keep config-level summary cap/route consistent so logs stay truthful; tool catalog compatibility if rerouting; unknown fields in GenerateOptions if marker attached (prefer WeakSet); future DSH freezing options would not matter with re-entry; recursion must be airtight.
- Alternative simpler prototype (if tests prove options writable in this rc.4): assign `options.messages = newMessages; options.maxTokens = safeCap` then `return next()`. Fewer moving parts but relies on non-frozen options; re-entry is safer.
- Alternative custom backend: implement `compaction` service (extend `CompactionEngine`, inject llm/tokenMeter/sessions/sessionProjections, register the same answered-route projection or simpler target choice); override presets to mount it. More control (chunked summary/fallback/prompt) but more code and must track upstream region/lock/shrink semantics.

## 10. Concrete implementation plan

### Step 0 — decide numeric policy (recommended)
- Keep model request maxTokens 32000 (no O change) and target threshold 231,808 (ratio .9, B 8192) OR lower O to 16000 and target 247,808 (ratio .95, B 8192, summary cap 16000). Literal 256K requires O=16000, B=0 and zero slack; not recommended unless user explicitly accepts zero margin + summary cap <=16000 + possible truncation.
- Decide summary route: same-provider (lower cost/cache reuse, needs reasoning/overflow testing) vs opencode-go 1M (guaranteed size, no high reasoning, loses cache reuse, requires opencode-go). Hybrid: config routes only capped providers to opencode-go; or guard fallback only when necessary.

### Step 1 — author preset overrides (config-only, no app.asar edits)
- Create local bundle dir (e.g. `dsh-compaction-policy`) with `package.json` (`dsh.bundle.patch: ./cordis.patch.yml`) and `cordis.patch.yml` containing the 5 preset overrides. Generate each `plugins` list by copying `APP/dsh-web-app/presets/<id>.patch.yml` verbatim into the patch entry and changing only the compaction-basic child config (and adding pruner to chat/minimal only if desired).
- Add compaction config (Option A or B): thresholdRatio, headroomTokens, maxTokens summary cap, retainRatio 0.16, compactionRetries 2, maxOverflowRetries 2, modelPolicies: opencode-go pin + (if chosen) per-capped-provider summarizationProvider/Model opencode-go/deepseek-v4.1-flash/maxTokens 32768.
- If lowering O: update `PROFILE/cordis.patch.yml` model maxTokens for gpt/pojia/pojia-codex/a3 to 16000 (and/or PML `maxTokens: 16000`), keep opencode-go 384000. Note PML will rewrite model config after detection; model maxTokens 16000 also caps conversation responses to 16K.
- Backup `PROFILE/cordis.patch.yml`, `PROFILE/package.json`, and llm-pi-ai model settings before changes. Install bundle via plugin_manager or edit profile patch directly; keep `patchReload: live` in mind (new sessions pick up).

### Step 2 — optional guard plugin (for strengthened prompt + hard safety)
- Add `dsh-compaction-guard` (or a host plugin in the same local bundle) per §9: stronger instruction, summary maxTokens clamp to model/window, optional reasoningEffort clearing, optional fallback route. No preset change needed for prompt transform; if it also enforces per-route thresholds dynamically (e.g. only for routes with W<=272K) it could replace some modelPolicies, but config policy is simpler/deterministic.
- If guard reroutes summary, update compaction config instead so `compaction/summary` logs the true route; guard should focus on instruction + maxTokens + reasoning + fallback on overflow.

### Step 3 — verification
1. **Static/config checks**: load a test config/validate schema; compute formula table; verify `plugin_manager list_plugins` shows preset-* rows active with no `broken`; confirm compaction-basic child config in the UI/preset read (`agentPresets.read` remote renders child YAML). Restart or open new sessions so new preset revision is used.
2. **Trigger test on capped provider**: new session using gpt (e.g. gpt-6.2-sol) with model selection; generate >threshold history (e.g. scripted long tool outputs or repeated turns). Inspect session log (`~/.dsh/sessions/<cwd>/session-*/session.v4.jsonl.zstd`, `zstd -dc`) for: `request/context` contextWindow=272000; assistant usage totals crossing expected threshold (231,808/247,808/256,000); `compaction/start`, `compaction/summary` (provider/model/maxTokens/shadowedTokenCount/shadowedSeqs/usage), replacement `user/message` replace, `compaction/end`; verify summary prompt+output usage <=272K and next assistant prompt shrinks.
3. **Summary safety tests**: (a) `/compact` on capped session at ~80%, ~95%, and near-window history; (b) huge single user message (e.g. 100K+ tokens/Chinese) after pre-step; (c) multiple large tool results in one step; (d) model switch opencode-go 1M -> capped gpt; (e) gpt high-reasoning summary truncation: confirm no `MAX_TOKENS` failure and no provider 400 on max_tokens; (f) if routed to opencode-go, verify summary usage fits 1M and conversation still capped.
4. **Uncapped respect test**: opencode-go session continues to use contextWindow 1,000,000 and triggers around pinned 550,464 (not 232K); verify subagent sessions inherit policy (spawn child in capped session; inspect child session log for same compaction events).
5. **Pruner/spill tests**: verify `compaction/prune` + `tool/result` replacement still occur when threshold crossed; verify no regression from preset overrides (tool list/persona unchanged; diff child plugin lists vs shipped).
6. **CJK/heuristic test**: Chinese-heavy conversation: check when trigger occurs relative to actual usage, whether retained tail actual tokens exceed expectation, and whether post-compaction prompt still above threshold; adjust headroom/retain if needed.
7. **Rollback**: remove preset overrides / uninstall bundle; restore profile backup; note PML-written model limits persist in llm-pi-ai settings unless restored; session logs are append-only (existing checkpoints remain; new agents use new composition).

## 11. Risks / edge cases

- **Literal 256K math**: impossible at O=32000; zero-slack at O=16000/B=0. Estimation error, provider framing, or CJK undercount can overflow immediately; `maxOverflowRetries` catches some but a failed summary on the capped route may not recover.
- **Summary maxTokens coupling**: default 65536 > model max 32000; and if O lowered to 16000, summary 16384 > model max 16000. DSH does not clamp explicit maxTokens; provider may reject with 400 or clamp; test each capped route.
- **Reasoning tokens**: gpt/pojia/pojia-codex/a3 profiles set `reasoning: high`; summary request omits reasoningEffort so default high is materialized; hidden reasoning consumes summary output cap -> MAX_TOKENS fail (compaction fails, pre-step warns and continues; overflow recovery preserves error). opencode-go has no high reasoning default (implied off). Mitigate via summary route or guard effort clearing, or larger summary cap (up to model max 32000) and test.
- **Overflow recovery worst case**: retainTokens=0 keeps only last node; near-window old history + small last node makes summary prompt + cap exceed 272K if summary stays on capped route; a failed recovery summary leaves original error. Larger-window summary model or guard fallback/chunking needed for hard guarantee.
- **Huge inputs**: pre-step compaction runs before new user messages are admitted (`agent.ts:286-312,423-461`); a huge new user message or many large tool results in one step can push the request past window before measurement; overflow recovery then tries to compact. Indivisible single message cannot be split. System+tools envelope alone (~93K actual in observed PTC session) cannot be compacted; README known limitations.
- **CJK heuristic**: 4 chars/token node pricing under-prices Chinese/CJK; usage baseline is accurate only after assistant responses and only for totalTokens; retention uses heuristic node prices (can retain much more actual CJK than retainTokens); new CJK deltas/model-switch estimates undercount. Observed session was mostly code/English; Chinese-heavy sessions need conservative headroom and live testing.
- **Default 65,536 summary cap + old 174K trigger**: fits 272K by formula in normal pressure, but maxTokens exceeds model max 32K; and a 50K+ overshoot can make 174K tier summary prompt + 65K exceed 272K (if T reaches 272K during pressure, prompt ≈272K-38.4K=233.6K+65.5K=299K -> overflow); default is not safe under overshoot either.
- **Pruner scope**: chat/minimal presets lack tool-result-pruner; if overriding all presets, decide parity. Pruner runs only at pressure/overflow; spill-policy caps each tool result at 12,500 tokens at execution. Pruner can trim recent tool results too (all surface tool/results >8192 chars).
- **Preset override maintenance**: full config.plugins replacement freezes child list; future DSH upgrades will not merge new preset rows; keep the local bundle patch generated from shipped files and diff on upgrade. Existing agents keep old revision until new session/restart.
- **Config reload/HMR**: PML and patch reload are live; new agents pick up new revision; running agents keep old. Local bundle installation executes host code (Full access/approval).
- **Logging/audit**: guard-level maxTokens/route/instruction changes are not reflected in `compaction/summary` event (`provider`/`model`/`maxTokens` reflect compaction config/summarizer target). Keep config as source of truth or accept audit mismatch.
- **Non-goals**: title requests are bounded (4096/4096/60s), not compacted; auto-review/PTC auxiliary calls outside compaction; surface compaction cannot shrink system/tools envelope; cannot split one indivisible message/tool unit; summary failures preserve latest durable surface.

## 12. Evidence index (primary file:line)

- Wiring/disable: `APP/dsh-web-app/cordis.patch.yml:664-678,708-714`; `APP/dsh-web-app/presets/ptc.patch.yml:5,69-85`; `standard:5,69-85`; `cordis:5,69-81`; `chat:5,32-41`; `minimal:5,24-33`; `APP/dsh-base/cordis.patch.yml:67-77,373-382,441-465`; `PROFILE/cordis.patch.yml:30-35,41-157,190-194`; `PROFILE/package.json:6-23`; `PROFILE/.dsh-provider-model-limits/state.json`.
- Preset share/inherit: `APP/dsh-agent-preset-registry/src/index.ts:145-164,275-354`; `src/mount.ts:26-36,204-216`; `APP/dsh-subagent/src/child-agent.ts:131-136,187-196`; `APP/dsh-agent-preset/README.md`.
- Config/formula: `APP/dsh-compaction-basic/src/config.ts:19-23,68-110,118-139,153-217,277-337`; `src/types.ts:16-51`; `src/index.ts:140-152`.
- Trigger/loop/overflow: `APP/dsh-compaction-basic/src/index.ts:64-73,86-103,181-285,300-310,322-401,437-489`; `APP/dsh-compaction-basic/src/region.ts:118-156,174-277,367-434,477-528,550-569`.
- Summary call/prompt: `APP/dsh-compaction-basic/src/summarizer.ts:28-53,103-158,165-188`; `README.md:62-90,197-243`.
- Token accounting: `APP/dsh-token-meter/src/index.ts:55-61,150-195`; `src/estimate.ts:13,73-103`; `src/route-pricing.ts:32-75`; `README.md` limitations; empirical session metadata above.
- LLM accounting: `APP/dsh-llm/src/index.ts:911-934,955-1013,1165-1178`; `APP/dsh-llm-pi-ai/src/adapter.ts:155-173,418-447,513-526`; `src/catalog.ts:1056-1066`; `src/config.ts:51,360-361,389-399,583`; `APP/dsh-agent-loop/src/agent.ts:286-312,423-461,594-635,638-725`.
- Pruner/spill/offload/checkpoint: `APP/dsh-compaction-tool-result-pruner/src/index.ts:136-182`; `src/config.ts:10-14`; `APP/dsh-spill-policy/README.md`; `APP/dsh-base/cordis.patch.yml:441-465`; `APP/dsh-compaction-image-offload/README.md`; `APP/dsh-session-checkpoint-policy/src/index.ts:63-82`.
- Provider caps: `PML/index.js:186-245`; `PML/src/limits.js:7-14,78-131`; `PML/cordis.patch.yml:4-23`; `PML/README.md`; `PROFILE/cordis.patch.yml:41-157`; session `request/context` evidence (272000 gpt, 271000 a3, 1000000 opencode-go).
- `/compact`: `APP/dsh-command-compact/src/index.ts:60-80`; `APP/dsh-compaction-basic/src/index.ts:437-489`.
- Re-entry feasibility: `APP/dsh-llm/src/index.ts:1165-1178`; `APP/cordis/src/events.ts:299-316`; `APP/dsh-session-title/src/index.ts:405-408`; `APP/dsh-timeline/src/reports.ts:493-532`.
- Prompt compose/override rules: `dsh-doc references/composition-reference.md:7-20`; `compositions.md:7,49-61,67-69` (inside `APP/dsh-agent-preset/skills/dsh-doc/`).

## 13. Direct answers to the task questions

1. **Why compaction-basic disabled?** It is not: root rows disabled by dsh-web-app (host token-meter ownership) and re-mounted per preset; PTC active by selectedDefault; profile does not override. Live session proves active.
2. **How auto-compaction wired/configured?** Per-preset BasicCompactionEngine; agent/pre-step pressure + model switch; agent/request-error overflow recovery; `/compact` manual; config defaults as §3; user config must override preset children (or a bundle), not root row.
3. **Trigger formula?** `floor(min(W*thresholdRatio, W-O-B))`, retention `floor((W-O)*retainRatio)` or retainTokens; table in §3.
4. **Summary request details?** provider/model = configured pair else answered route -> header -> options; maxTokens = policy maxTokens (default 65536, summary output cap only); no reasoningEffort; timeout = stream idle 300s + abort signal; single attempt (no llm-retry/SDK retry); prompt = system+tools+shadowed+instruction (prefix-cache alignment); insertion = user message replace with preamble+tags, source compact-checkpoint, bracketed by log events.
5. **Can summary overflow?** Yes, especially overflow recovery retain=0 near window, huge post-pre-step input, default 65536 cap, or maxTokens > model max; fail-closed, not split.
6. **Relationship W/O/threshold?** O is reserved output tokens from header/adapted model maxTokens; threshold capped by W-O-B; both W and O matter; 256K impossible with W=272K/O=32K.
7. **Subagents/summary/title?** Subagents inherit preset and get own session compaction on same shared engine; summary calls bypass agent loop/compaction; title is bounded direct stream with 4096/4096/60s; auto-review auxiliary direct call.
8. **New plugin/code needed?** Trigger-only-on-capped: no (config). Strengthened retention prompt: yes (no config hook; guard or custom backend; system prompt hack possible). Hard non-overflow summary: config mitigation via opencode-go summary routing/safe caps; code guard needed for worst-case guarantee.
9. **Implementation plan/verification?** §10.
