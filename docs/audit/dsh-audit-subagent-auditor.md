# DSH 0.3.0-rc.4 — Subagent concurrency & model/request inheritance audit

Auditor: subagent-auditor (task-5). Read-only audit; nothing in the profile, plugins, or app was modified.
Sources inspected from the installed app: `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/` (extracted copy at `/tmp/dsh-src/<pkg>/`; paths below use the package-relative source path). Live state inspected in the active profile and in the current project's session logs.

## Verdict

1. **100 concurrent subagents per main session is a config-only change.** The schema accepts any positive safe integer up to `Number.MAX_SAFE_INTEGER`; enforcement reads the live setting at every admission; the UI accepts 100. Set `subagent.maxActiveSubagents: 100` in `/Users/mrio/.dsh/profiles/desktop/cordis.patch.yml` (currently 20 at lines 4–7). No plugin/code change is required.
2. **Model/provider/channel/effort/request-config inheritance is already the effective default and was verified end-to-end in today's live logs.** Each child gets `model/selection` = parent's current `provider/model/reasoningEffort` at creation; effective `maxTokens`/contextWindow/api/baseURL/retryPolicy come from the same provider/model config.
3. **Nothing currently turns inheritance off in this profile:** `subagent-model-selection-settings` is absent (=> `defaultModel: undefined`, `enabled: false`), no `tool-subagent` instance sets `agentOptions` route fields, and spawn/fork providers declare no `agentRouteDefaults`.
4. **Two auxiliary request paths do NOT use all of the main request's configuration** (relevant to "summary/title use the same configuration"):
   - **Session title**: uses the session's logged request **route** (provider/model) but forces `reasoningEffort = model.reasoning.efforts[0]` (currently **low**, while main runs **high**) and `maxOutputTokens: 4096` (main maxTokens currently 384000). Config-only knobs cannot make it use high; code change or a replacement title provider is needed. Subagent sessions do not produce title LLM requests at all.
   - **Compaction summary** (active per preset even though root entries are disabled): uses the per-agent conversation route and `maxTokens` default **65536** (headroom), and does **not** forward `reasoningEffort` (so it resolves the adapter/profile default; for opencode-go there is no profile-level default effort, unlike main's explicit high). Details and evidence below.
5. **Correction to the shared brief:** `compaction-basic`, `command-compact`, and `tool-result-pruner` are disabled only at the **root** layer by `dsh-web-app/cordis.patch.yml`; the web presets re-add them in an isolated per-agent `compaction` group. Per-agent compaction is therefore active in PTC/standard/chat/minimal; historical session logs confirm compaction/prune/summary/end events. Only the root host-level entries are off.

---

## 1. Concurrency limit (`maxActiveSubagents`)

### Schema & default
- `@deepseek-ai/dsh-subagent/src/index.ts:188-201` — Host config:
  - `maxDepth: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(1).volatile()`
  - `maxActiveSubagents: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(8).volatile()`
  - **100 is valid**; max is `2^53-1`, min 1.
- `@deepseek-ai/dsh-subagent/src/index.ts:228,237-240` — manager receives `() => this.maxActiveSubagents`; getter reads the live Config reference.
- `@deepseek-ai/dsh-subagent/src/index.ts:242-253` — `resolveMaxDepth()` uses `config.maxDepth` when tools omit their own depth.

### Enforcement
- `@deepseek-ai/dsh-subagent/src/activation.ts:15-41` — `ActivationPool`: a Set of slots; `reserve(capacity)` throws `SubagentError` code `ACTIVATION_LIMIT_REACHED` with message `subagent limit reached (active child limit: N); wait for an existing child to finish or complete this work with the current agents` when `slots.size >= capacity`.
- `@deepseek-ai/dsh-subagent/src/manager.ts:883-899` — `materialize()` calls `this.rootPool(inputs.root).reserve(this.maxActiveSubagents())` for every new child **and every non-maintenance cold resume**. Model-selection maintenance restore reserves no slot (`:891-894`).
- `@deepseek-ai/dsh-subagent/src/manager.ts:966-986` — `capacityOf()` reads `running = pool.size`, `limit = maxActiveSubagents()`; `rootPool` is a `WeakMap<Agent, ActivationPool>` keyed by the exact tree root. **All descendants of one main session share one pool; the root consumes no slot.** Different main sessions have independent pools.
- `@deepseek-ai/dsh-subagent/src/manager.ts:330-343,444-461,888-899` — local and external starts both reserve; `startExternalNamed` goes through `materialize`.
- `@deepseek-ai/dsh-subagent/src/manager.ts:1171-1221,1240-1305` — local settlement watcher: when a child becomes idle with **no pending inbox input**, the activation is closed/disposed, removed from `resident`, and `releaseSlot()` runs. Starting/stopping children and children with queued input keep their slot; idle children with parked input stay resident and counted. Sending to a resident child reuses the existing slot; continuing a cold child via `send_message`/browser prompt restores it and consumes a slot.
- `@deepseek-ai/dsh-subagent/src/manager.ts:1426-1491` — cold restore reserves via the same `materialize` (unless maintenance selection); `@deepseek-ai/dsh-subagent/src/manager.ts:1370-1404` delivers to resident or restores absent targets.
- `@deepseek-ai/dsh-subagent/README.md:49-59` documents the same rules (default depth 1 = direct children only; default capacity 8; running counts starting/idle-resident/stopping/external; raising applies live, lowering does not kill residents).
- Error mapping to browser: `@deepseek-ai/dsh-subagent/src/control.ts:65-98` maps `ACTIVATION_LIMIT_REACHED` → `subagent/delivery-unavailable`.
- Tool visibility: `@deepseek-ai/dsh-tool-subagent/src/index.ts:225` interpolates `ctx.subagents.maxActiveSubagents` into the shared delegation guidance at render time; `:287` marks `subagent` concurrency-safe. `@deepseek-ai/dsh-tool-subagent-control/src/list-agents.ts:61-100` returns `{running, limit}` and renders `Subagent capacity: running=R, limit=L`.

### Effective profile state (100 change)
- `/Users/mrio/.dsh/profiles/desktop/cordis.patch.yml:4-7`:
  ```yaml
  - id: subagent
    name: "@deepseek-ai/dsh-subagent"
    config:
      maxActiveSubagents: 20
  ```
  `maxDepth` is omitted → schema default **1** (main can spawn direct children; children cannot spawn grandchildren; grandchild attempts throw `DEPTH_EXCEEDED` via `child-agent.ts:49-58` + `manager.ts:359`).
- Home/machine patch `/Users/mrio/.dsh/cordis.patch.yml` only inserts MCP clients; no `subagent` override. No other profile state file contains subagent settings (verified by scan of `/Users/mrio/.dsh/profiles/desktop` non-`node_modules` files and `~/.dsh/storages`).
- Live confirmation: `list_agents` in this running session reports `Subagent capacity: running=3, limit=20`.
- UI editor path: `@deepseek-ai/dsh-client-ui-settings-subagent/src/client/subagent-limits-card-controller.ts:28-48` binds `maxDepth` (floor 0) and `maxActiveSubagents` (floor 1) with integer parsing; `/tmp/dsh-src/dsh-client-ui-settings-subagent/src/client/index.ts:50,62` binds namespace `subagent`. It would persist into the profile patch via settings/config-editor (or home patch if home ever overrides the entry; it does not).
- UI also accepts 100: parse requires only `Number.isSafeInteger(value) && value >= 1` (`subagent-limits-card-controller.ts:30-37`); schema has no lower cap than `MAX_SAFE_INTEGER`.

### Practical notes
- `@deepseek-ai/dsh-agent-loop/src/index.ts:162-177` + `@deepseek-ai/dsh-tools/src/batch.ts:24`: `agent-loop.maxParallelToolCalls` defaults to **10** in-flight parallel-safe tool calls per step. It is not set in profile/base. It does **not** cap total live subagents (starts are fast and drain in rolling batches; the model can also issue more calls on later steps while earlier children run). Raising it (e.g. to 100) is optional if you want a single assistant message with 100 concurrent start calls in flight at once.
- With `maxDepth: 1`, "100 per main session" means up to 100 direct children. Team members are subagents too (`@deepseek-ai/dsh-agent-team/src/index.ts:62-66`: removed `maxMembers`; teammates are subagents and share subagent limits; only `maxTasks: 256` remains from `dsh-base/cordis.patch.yml:387-390`). All team members count against the same 100 pool.
- `dsh-tool-agent-team` installs team tools/guidance only; it does not create agents itself (`@deepseek-ai/dsh-tool-agent-team/src/index.ts:101-135,136-262`).

---

## 2. Model / provider / reasoning / request-config inheritance

### The inheritance chain (spawn & fork, in-process)
1. **Main session route source** — browser session creation/resume passes `agentOptions: this.agentOptions()` (`@deepseek-ai/dsh-api-session-controller/src/agent.ts:315-319,439-454,470-478`), which is live getters over `ctx.agentDefaultModel.currentSelection()` (provider/model/reasoningEffort). `@deepseek-ai/dsh-agent-default-model/src/index.ts:52-74` reads the profile-patch entry `agent-default-model` (currently opencode-go / deepseek-v4.1-flash / high).
2. **User model switch** — main session picker → `session.selectModel` (`@deepseek-ai/dsh-client-ui-model-selection/src/client/service.ts:76-84`, main vs child routing) → `@deepseek-ai/dsh-api-session-controller/src/commands.ts:165-184`: validates via `llm.resolveCallConfig`, calls `agent.model.select(selected)` (appends durable `model/selection`), and saves `agentDefaultModel` in the background. A child session's picker routes to `subagents.selectModelByUser` and only changes that child's own log (`@deepseek-ai/dsh-client-ui-model-selection/src/client/directory.ts:87-96,105-135,158-162`; `@deepseek-ai/dsh-subagent/src/index.ts:552-589`).
3. **Current parent selection** — `AgentModel.current()` = recorded `pending ?? lastUsed` selection projection, else live `options.provider/model/reasoningEffort` (`@deepseek-ai/dsh-agent/src/model-selection.ts:73-122`; state for `model/selection` events and `request/header` folds at `:78-90`).
4. **Delegation capture** — `parentAgentOptionsForDelegation(parent)` = parent's non-route options (e.g. `maxTokens`) spread with `parent.model.current()` (`@deepseek-ai/dsh-subagent/src/child-agent.ts:60-78`).
5. **Child options merge** — `resolveChildAgentOptions(parent, requested, childDepth)` starts from parent provider/model/reasoningEffort/maxTokens, overlays requested options, stamps depth; if the route changed and request named no effort it deletes inherited effort so the new model resolves its own default (`@deepseek-ai/dsh-subagent/src/child-agent.ts:80-112`).
6. **Initial selection pinned in child log** — manager computes `childDepth`, `agentOptions`, `initialModel`, validates explicit route when requested, and appends `model/selection` = initial model in the child's own log (`@deepseek-ai/dsh-subagent/src/manager.ts:359-374,402-412,1025-1031`). The initial choice is recorded even when identical to the parent's.
7. **Request construction** — agent-loop step preparation builds `seedConfig` from persisted header controls plus the step's selection, calls `ctx.llm.prepareCall`, which materializes adapter defaults (`maxTokens`/reasoning effort) and records `request/header` + `request/context.contextWindow` (`@deepseek-ai/dsh-agent-loop/src/agent.ts:594-635,648-705`; `@deepseek-ai/dsh-llm/src/index.ts:906-941,955-1012`).
8. **Provider/model config supplies channel + limits** — same provider id/model id → same `api`, `baseURL`, `apiKeyEnv`, headers, transport, `retryPolicy`, `reasoning` default, `reasoningEfforts`, `contextWindow`, `maxTokens`, etc. from `llm-pi-ai` config. Pi-ai adapter builds `modelInfo` (`@deepseek-ai/dsh-llm-pi-ai/src/adapter.ts:407-447`), uses `profile.reasoning` as default `:477-480`, and only treats a profile-declared model `maxTokens` as request default `:418-438` + `catalog.ts:1056-1066`.
9. **Child preset** — `childSessionMeta` inherits parent's `composedPreset` unless explicitly selected (`@deepseek-ai/dsh-subagent/src/child-agent.ts:127-144`); `applyChildComposition` calls `agentPresets.composeFrom(childCtx, parent.ctx)` when no independent preset (`:182-198`). So children run the same preset (PTC in this profile) and the same delegation-tool config.
10. **Cold resume** — restoration reads the child's own recorded `modelSelection.next` (`source.projections...`) and descriptor route, never the creator/root's current model (`@deepseek-ai/dsh-subagent/src/manager.ts:1432-1484`; `@deepseek-ai/dsh-subagent/src/model-selection.ts:24-52`; `@deepseek-ai/dsh-subagent/README.md:156`).

### Providers (active)
- `@deepseek-ai/dsh-subagent-spawn-in-process/src/index.ts:34-46`: capabilities `agentOptions/agentPreset/outputSchema/depthLimit = true`, `inheritsParentContext = false`, `continuable = true`, no `agentRouteDefaults`.
- `@deepseek-ai/dsh-subagent-fork-in-process/src/index.ts:34-45`: `agentOptions/outputSchema/depthLimit = true`, `agentPreset = false`, `inheritsParentContext = true`, `continuable = true`, no `agentRouteDefaults`.
- Active registry names: `spawn` and `fork` (`dsh-base/cordis.patch.yml:395-403`). No external/ACP provider is mounted in this profile.
- No code reads `agentDefaultModel` for children; it is only the top-level/headless session default and model catalog default (`@deepseek-ai/dsh-api-session-controller/src/commands.ts:301`, `@deepseek-ai/dsh-api-settings-controller/src/models.ts:20-22,66-69,121-146`, `dsh-headless`). Children inherit it indirectly through the parent's live options when the parent has no recorded choice yet.

### Tool-side route resolution & override points (`@deepseek-ai/dsh-tool-subagent`)
- Config schema: `src/index.ts:86-106` — `modelSelection` default false, `modelDiscovery` default false, `agentOptions` optional (provider/model/reasoningEffort/maxTokens), `agentPreset`/allowedAgentPresets, `maxDepth`.
- Execute flow: `src/index.ts:288-358`.
  - `modelRequest = delegationModelRequest(args)` (`src/model-selection.ts:90-96`; empty strings count as omitted).
  - `settingsRoute = defaultRoute()` only when tool `modelSelection` is true, provider has no `agentRouteDefaults`, and tool has no `agentOptions.provider/model` (`src/index.ts:199-208,295-297`).
  - `configuredChildAgentOptions`:
    - if `settingsRoute` set → `{...config.agentOptions, ...settingsRoute, reasoningEffort: undefined}` (host default overrides parent **and clears parent effort**);
    - else if preflight needed and provider defaults exist → `{...providerRouteDefaults, ...config.agentOptions}`;
    - else `config.agentOptions` (undefined in shipped presets) → parent inheritance.
  - `requestedAgentOptions(...)` (`src/model-selection.ts:126-151`):
    - no route fields → configured options (or undefined) → parent inheritance;
    - explicit provider/model required together; `reasoning_effort` requires both; explicit pair without effort returns `reasoningEffort: undefined` (clears inherited effort);
    - disabled `modelSelection` → `MODEL_SELECTION_DISABLED`;
    - authorization: `assertAllowedModelSelection` (`src/model-selection.ts:160-175`): with policy `routes`, route must be listed; with policy undefined (host setting disabled/absent), route must equal parent's live `parentOptions.provider/model`.
  - `maxDepth = ctx.subagents.resolveMaxDepth(config.maxDepth)`; start via `ctx.subagents.startActivation` (`src/index.ts:341-357`).
  - `preflightChildLlmRoute` only for non-continuable providers (`src/index.ts:319-339`; `src/model-selection.ts:198-218`).
- Host model-selection settings service: `@deepseek-ai/dsh-tool-subagent/src/model-selection-settings.ts`:
  - Config namespace/service `subagentModelSelection`, entry id `subagent-model-selection-settings`: `enabled` default false, `allowedModels` default [], `defaultModel` default undefined (`:33-39`).
  - `allowedRoutes()`: returns undefined when disabled; validates enabled list non-empty/unique (`:52-60`).
  - `defaultRoute()`: returns configured route regardless of `enabled`, undefined when unset (`:62-70`).
- Preset tool configs (shipped):
  - `dsh-base/cordis.patch.yml:412-425`: root `subagent` (`spawn`, no modelSelection) and `subagent_fork` (`fork`, no modelSelection); both are disabled at root by `dsh-web-app/cordis.patch.yml:684-691` and re-added by presets.
  - `dsh-web-app/presets/ptc.patch.yml:86-115` and `standard.patch.yml:86-115` (same shape): inside `delegation` group, `tool-subagent` has `provider: spawn, toolName: subagent, modelSelection: true, modelDiscovery: true`; `tool-subagent-fork` has only `provider: fork, toolName: subagent_fork` (no model selection, to preserve inherited-prefix reuse). `minimal`/no delegation tool; `chat` no delegation tool.
  - Active preset default: `dsh-web-app/cordis.patch.yml:711-714` sets `default: standard`; **profile patch overrides `selectedDefault: ptc`** (`/Users/mrio/.dsh/profiles/desktop/cordis.patch.yml:190-194`). `@deepseek-ai/dsh-agent-preset-registry/src/index.ts:96-101`: `defaultId = selectedDefault ?? default` → **ptc** for new sessions. Current session is PTC (tool-registry-ptc / run_code active).
  - Registry docs: a user override of a preset replaces the complete child list and does not merge future builtin changes (`@deepseek-ai/dsh-agent-preset-registry/README.md:48,101`). So changing shipped preset tool config from the profile is possible only as a full preset override (brittle).
- Authoring docs: `@deepseek-ai/dsh-tool-subagent/README.md:77-81` explicitly states the above precedence and inheritance semantics (host `defaultModel` replaces parent inheritance for calls without route fields, whether or not selection is enabled; tools with `modelSelection` disabled ignore it; explicit pair without effort clears inherited effort; providers without defaults capture parent `agent.model.current()` including an unused choice, retaining configured `maxTokens`).

### Why children currently inherit (profile state)
- `subagent-model-selection-settings` is **not present** in `/Users/mrio/.dsh/profiles/desktop/cordis.patch.yml`, and not in home patch → `enabled: false`, `allowedModels: []`, `defaultModel: undefined`. UI label for `defaultKey === ''` is "Same as parent agent" (`@deepseek-ai/dsh-client-ui-settings-subagent/src/client/SubagentModelSelectionFields.tsx:57-60`).
- No `agentOptions` on `tool-subagent` in PTC/standard presets; no provider route defaults. So spawn children inherit parent.
- **Fork children always inherit parent** (no route fields, `modelSelection` false, host `defaultModel` ignored because `settingsDefaultRoute` requires `modelSelectionEnabled`).
- PTC exposes model-facing `provider/model/reasoning_effort` args, but with host `enabled: false`, any explicit different route is rejected (`MODEL_ROUTE_NOT_ALLOWED`); only the parent's exact route is allowed. **Caveat:** the parent model *can* pass the parent's provider+model plus a different `reasoning_effort` (or same route with effort) and that is accepted, because policy falls back to parent route only. If the user means "only the user may ever change a subagent's settings", that same-route effort override is the only model-facing deviation available in the current state; removing it requires disabling `modelSelection` on the shipped preset tools (full preset override or plugin-level change).
- `preset-selection.ts:66-76`: `agent_preset` is only exposed when `allowedAgentPresets` is configured; not configured in shipped presets → no preset override from the model.

### Live verification (today, 2026-12-20 ~10:41, project `/Users/mrio/task/project/清理本机`)
Session logs under `/Users/mrio/.dsh/sessions/--Users-mrio-task-project-~6E05~7406~672C~673A--/<session>/session.v4.jsonl.zstd`:
- Lead/main session `session-2b24284a-1ac2-40e3-af2a-58300fd6a586`: no `model/selection` event; first `request/header` (seq 12) = `{provider: opencode-go, model: deepseek-v4.1-flash, reasoningEffort: high, maxTokens: 384000}`, `adapterDefaults: {maxTokens: true}`; `request/context` (seq 13) = `contextWindow: 1000000`. (Effective default from `agent-default-model`.)
- Five child sessions spawned at 10:41 (including `a1b21c8f-...` "Audit subagent inheritance"): each seq 1 `model/selection` = `{provider: opencode-go, model: deepseek-v4.1-flash, reasoningEffort: high}`; seq 14 `request/header` identical route/effort/`maxTokens: 384000` + `adapterDefaults: {maxTokens: true}`; seq 15 `request/context` `contextWindow: 1000000`. So provider, model, reasoning effort, output default, and context window all match the main session.

---

## 3. Session title requests

Path: `@deepseek-ai/dsh-session-title` service + active provider `@deepseek-ai/dsh-session-title-first-prompt-llm` (base entry id `session-title-llm`, `dsh-base/cordis.patch.yml:60-77`). Experimental all-prompts titles bundle is not in the profile bundle list (`/Users/mrio/.dsh/profiles/desktop/package.json:6-17`).

- **When title LLM runs**: automatic scheduling only for `user/message` with `source.kind === 'user'` (`@deepseek-ai/dsh-session-title/src/index.ts:138-144,556-585`). First-prompt scheduling requires `!header.isSeeded && header.origin !== 'subagent' && count === 1 && title undefined` (`:568-575`). Subagent task prompts are agent-sourced, and subagent origins are excluded → **subagent sessions do not generate model titles**; they only get the deterministic fallback (when applicable). Explicit rename/refresh also uses the request route (`:504-518`).
- **Route capture**: automatic title waits for the main `request/header`, then passes `{provider: header.config.provider, model: header.config.model}` as `request.route` (`:587-613`).
- **Route resolution in provider**: if `session-title-llm` config sets both `provider` and `model`, that pair wins; otherwise uses `request.route`; errors if neither (`@deepseek-ai/dsh-session-title-llm/src/index.ts:183-195`). Base config sets neither (`dsh-base/cordis.patch.yml:67-77`), so title uses the main route.
- **Divergences from main request**:
  - Reasoning effort is forced to the **lowest supported effort**: `selectReasoningEffort = model => model.reasoning?.efforts[0]?.id` (`@deepseek-ai/dsh-session-title-first-prompt-llm/src/index.ts:76-78`, passed at `:157`; same in all-prompts provider `:76-78`). `prepareCall` applies that via its `configure` callback (`@deepseek-ai/dsh-session-title-llm/src/index.ts:255-264`).
  - Output cap is fixed by config `maxOutputTokens: 4096` (`dsh-base/cordis.patch.yml:67-77`; `@deepseek-ai/dsh-session-title-llm/src/index.ts:255-264`); timeout 60s; input cap 4096 bytes. It does not use the main request's maxTokens/effort.
  - Request is marked `purpose: 'session-title'` and logged as `session/title-llm-request` with route/maxTokens/reasoningEffort (`@deepseek-ai/dsh-session-title-llm/src/index.ts:265-281`).
- **Live evidence**: lead session seq 15: `session/title-llm-request` = `{titleProvider: "session-title-first-prompt-llm", route: {provider: "opencode-go", model: "deepseek-v4.1-flash"}, maxTokens: 4096, reasoningEffort: "low"}`; seq 16 accepted provider title on that same route. Main request at seq 12–13 uses `reasoningEffort: high`, maxTokens 384000, contextWindow 1,000,000. Child sessions contain **no** `session/title-llm-request` events.
- **Config-only fix?** No. `session-title-llm` has no reasoning-effort knob; provider/model override pair would only pin a (possibly different) route and still pick `efforts[0]`. To make titles use the main selection's effort (and optionally maxTokens), you need a code patch to the title provider(s) or a custom title provider/plugin (only one title provider may be registered).

---

## 4. Summary / compaction requests

**Important activation fact:** the root entries `compaction-basic`, `command-compact`, `tool-result-pruner` are disabled by `dsh-web-app/cordis.patch.yml:671-678`, but **presets re-add them per agent** in an isolated `compaction` group:
- `dsh-web-app/presets/ptc.patch.yml:69-85` (compaction-basic + command-compact + tool-result-pruner with thresholdChars 8192/head 4096/tail 1024)
- `standard.patch.yml:69-85`, `chat.patch.yml:35-41`, `minimal.patch.yml:27-33`, `cordis.patch.yml:69-81` (same pattern)
- Active default PTC means main agents **and** children (same preset) mount compaction-basic + pruner. Historical session `session-1b54da9f-...` in this project contains `compaction/prune`, `compaction/start`, `compaction/summary`, `compaction/end` events, empirically confirming per-agent compaction/pruner are active. Root-level disabling only avoids duplicate host-plane instances.

**Summary request mechanics (compaction-basic):**
- Runs per Agent via `agent/pre-step` (pressure and model-switch compaction) and `agent/request-error` context-overflow recovery (`@deepseek-ai/dsh-compaction-basic/src/index.ts:181-284`); `summarize()` hook at `:287-309`.
- Route selection: configured `summarizationProvider`/`summarizationModel` if set; else `conversationTarget(agent, answered)` = first complete route among the route recorded on the latest assistant message, latest `request/header`, and fallback `agent.options` (`@deepseek-ai/dsh-compaction-basic/src/index.ts:90-103`; `summarizer.ts:109-117`). For a child, that is the child's own inherited/recorded route; model changes are priced against the previous route.
- Request shape: `ctx.llm.stream` one-shot with `provider/model = target`, replayed conversation system/tools/messages + final compaction instruction, `maxTokens: config.maxTokens`, `purpose: 'compaction'`, same session id; **no `reasoningEffort` passed** (`@deepseek-ai/dsh-compaction-basic/src/summarizer.ts:103-158`).
- Defaults: `headroomTokens = 65536`, `maxTokens = headroomTokens` → **summary output cap 65536** by default; `thresholdRatio 0.8`, `retainRatio 0.16` (`@deepseek-ai/dsh-compaction-basic/src/config.ts:19-23,75-79`). Policy is resolved per exact provider/model override; pressure threshold = `min(contextWindow*0.8, contextWindow - reservedCompletionTokens - headroomTokens)` (`config.ts:142-217`; reserved uses header maxTokens else adapter default `:80-88`).
- Reasoning effort on summary: `ctx.llm.stream` → `resolveCallWithInfo` sets `reasoningEffort = requested ?? reasoning.defaultEffort` (`@deepseek-ai/dsh-llm/src/index.ts:907-940,1063-1078`). With no explicit request and no configured `summarization` pin, it follows the provider profile's `reasoning` or the model's implied default. In this profile `opencode-go` has no `reasoning` default field (profile patch `:128-139`), and deepseek-v4.1-flash supports low/high/max (no `off`), so `defaultEffort` is undefined → the summary does **not** carry the main's explicit `high`; pi-ai receives no reasoning option (`@deepseek-ai/dsh-llm-pi-ai/src/adapter.ts:418-438,477-480`). For providers that declare profile `reasoning: high` (gpt/pojia/pojia-codex), a summary would default to high.
- Subagent summaries: children inherit the preset (including compaction-basic) and have their own context/limits from the same model config; their summary route is their own inherited/recorded route. No special subagent opt-out or separate model was found.
- Mismatch vs "same configuration": route is same, but summary `maxTokens` defaults to 65536 (not the model's 384000 or capped 32000; and on capped 272K/32K models a 65536 output cap is larger than the model's configured maxTokens — relevant overflow risk for task-4) and summary effort is not taken from the session's selected `high`. Config-only: set `compaction-basic` config `summarizationProvider/Model` to pin route (still effort=profile default, maxTokens configurable), `maxTokens`, `headroomTokens`; per-model policies via `modelPolicies`. To forward the session's explicit effort, a code patch (compaction-basic summarizer / agent options) or an `llm/stream` middleware plugin for purpose `compaction` is needed.

---

## 5. Adjacent auxiliary request (for completeness)

- `@deepseek-ai/dsh-experimental-auto-review` is an active bundle (`/Users/mrio/.dsh/profiles/desktop/package.json:14`; `dsh-experimental-auto-review/cordis.patch.yml:1-4`). Its risk-classifier request reads `session.requestHeader()` provider/model (`src/index.ts:405-422,572-578`) and calls `ctx.llm.stream` with `temperature: 0`, `purpose: 'auto-review'`, no `reasoningEffort`, no `maxTokens` (`:686-696`). So it reuses the session route but not explicit effort/maxTokens (adapter defaults apply). Only relevant under Auto approval mode; current default profile permission preset is `danger-full-access` (`/Users/mrio/.dsh/profiles/desktop/cordis.patch.yml:176-189`).
- `dsh-timeline` has a `timeline-report` purpose (`dsh-timeline/src/summary.ts:41`) but is not referenced by active base/web/desktop patches (not mounted).

---

## 6. Stored state summary (relevant files)

| What | Where | Current value |
|---|---|---|
| Subagent capacity/depth | `/Users/mrio/.dsh/profiles/desktop/cordis.patch.yml:4-7` | `maxActiveSubagents: 20`; `maxDepth` omitted → default 1 |
| Default main model | same `:30-35` | `opencode-go / deepseek-v4.1-flash / reasoningEffort: high` |
| Provider/model configs | same `:41-157` | opencode-go `contextWindow 1000000, maxTokens 384000`; gpt/pojia/pojia-codex/a3 `272000/271000, maxTokens 32000`; `a3`/`opencode-go` `retryPolicy.mode: always` |
| Subagent model-selection setting | absent from profile patch & home patch | defaults: `enabled:false, allowedModels:[], defaultModel:undefined` ("Same as parent agent") |
| Default preset | same `:190-194` | `default: standard`, `selectedDefault: ptc` → PTC active |
| Home/machine patch | `/Users/mrio/.dsh/cordis.patch.yml` | only MCP client inserts; no subagent/model overrides |
| Profile manifest | `/Users/mrio/.dsh/profiles/desktop/package.json` | bundles list; `patchReload: live` (HMR watches patches; config-editor writes profile patch, or home patch only if home overrides the entry) |
| Session logs | `/Users/mrio/.dsh/sessions/<encoded-cwd>/<session>/session.v4.jsonl.zstd` | `model/selection`, `request/header`, `request/context`, `model/selection`, `session/title-llm-request`, `compaction/*` |
| Old settings import | `/Users/mrio/.dsh/settings.yaml.imported` | legacy, not active |
| Plugin private state | profile `.dsh-provider-model-limits/state.json`, `.dsh-channel-balance/routes.json` | provider detection/routes only; not model selection |

---

## 7. Concrete change plan

### A. 100 concurrent subagents (config only, single edit)
In `/Users/mrio/.dsh/profiles/desktop/cordis.patch.yml` under `- id: subagent`:
```yaml
config:
  maxActiveSubagents: 100
```
- Optionally add `maxDepth: 2` (or higher) **only if** children should be allowed to spawn grandchildren; all levels still share the same 100-slot pool per main session. Default 1 = direct children only.
- Optional: set `agent-loop.maxParallelToolCalls` (default 10) higher if you want one assistant message with >10 simultaneous in-flight tool calls; not required for 100 concurrently active children.
- No plugin/code changes required. Schema, pool, UI, tool guidance, and `list_agents` capacity all consume the live value.
- Apply via UI **Plugins → Subagent → Limits → Subagent parallelism limit = 100 → Save**, or edit the patch (patchReload is live; HMR watches the profile patch). Avoid concurrent UI save + manual edit.

### B. Keep inherit-main as the default (no change needed today; guardrails)
- Leave `subagent-model-selection-settings` without `defaultModel` (keep UI "Default Subagent model" = "Same as parent agent"). If a default model was ever saved, clear it (and verify no `defaultModel`/route override appears in profile/home patch).
- Keep `subagent-model-selection-settings.enabled: false` unless the user explicitly wants the model to choose among an allowlist. When false, explicit tool routes are limited to the parent's exact provider/model.
- Do not add `agentOptions.provider/model/reasoningEffort/maxTokens` to `tool-subagent` in presets/patch; such values would override parent inheritance.
- Keep `agent-default-model` as the desired default for new main sessions; main model switches update both the session's `model/selection` and the saved default. Children spawned after a switch inherit the new route/effort; previously created children keep their creation-time selection (cold resume restores the child's own selection, not the parent's current model).
- If strict "only the user may override anything" is required: the only remaining model-facing deviation is same-route `reasoning_effort` via explicit provider+model args. Removing it needs `modelSelection: false` on shipped preset `tool-subagent` entries, which means replacing the preset definitions (full `config.plugins` list; brittle) or patching/plugin-level interception. Probably unnecessary unless the user objects to same-route effort tweaks. PTC/standard both expose modelSelection/modelDiscovery; fork always inherits.

### C. If title/summary must use the exact main request config
- **Title**: requires code change in `dsh-session-title-first-prompt-llm` (and all-prompts if enabled) to select the session/current effort instead of `efforts[0]`, or a custom title provider/plugin; optionally raise `maxOutputTokens` from 4096. Config-only cannot do it.
- **Summary/compaction**: config can pin `summarizationProvider/Model`, `maxTokens`, `headroomTokens`/modelPolicies on `compaction-basic` (must patch the preset-owned entry or configure via preset override; note root `compaction-basic` is disabled). Forwarding the session's explicit reasoning effort requires code change or an `llm/stream` middleware for `purpose: 'compaction'`. Coordinate with task-4/compaction-auditor; also note capped providers (272K/32K) vs default summary output cap 65536.
- **No change needed** for subagent paths: already inherit route/effort/maxTokens/context.

---

## 8. Risks / limitations to flag

1. **Load/rate limits**: 100 simultaneous children mean 100 concurrent model streams (each can issue tool calls); provider rate limits, quota burn, and memory/disk session growth scale ~linearly. There is no global cross-session cap; each main session gets 100. Team mode shares the same 100 pool.
2. **Idle/queued children still count while resident**: children with pending inbox input or stopping remain counted; idle children without pending input are auto-disposed and release their slot. A parent can be blocked by its own 100 live children; admission does not queue (`ACTIVATION_LIMIT_REACHED`).
3. **Depth default 1**: workers cannot spawn grandchildren unless `maxDepth` is raised; at depth 1 the tool stays visible (cache-stable) with a "do not call" guidance and manager rejects with DEPTH_EXCEEDED.
4. **Existing children are pinned**: inheritance occurs at creation; changing the main model/effort later does not retarget already-created children; cold-resumed children restore their own last selection. UI child model picker writes only that child (`subagents.selectModelByUser`).
5. **Host default-model override**: setting "Default Subagent model" replaces parent inheritance for spawn calls without route fields and clears inherited effort (uses model default effort); fork tool ignores it. Clearing restores inherit.
6. **Model-facing explicit route args**: with `enabled:false`, only parent's exact route is allowed; same-route effort changes still permitted. With `enabled:true`, any listed `allowedModels` route can be chosen by the model (and `settingsRoute`/explicit pair semantics above).
7. **Title/summary do not fully mirror main config** (effort and output caps differ). If the user expects exact parity, config-only won't satisfy it; plan a code/plugin change.
8. **False "compaction disabled" premise**: root entries are disabled, but preset-owned compaction/pruner are active; do not assume summary requests are off. (Flagged to compaction-auditor.)
9. **Profile patch write conflicts**: HMR is live; concurrent UI settings save and manual patch edit can conflict. Prefer one path.
10. **Temperature/stop/provider extras**: not part of `AgentOptions`; no per-session UI override exists. Provider config (e.g., pi-ai provider defaults) applies equally because children use the same provider/model route.

---

## 9. Safe verification steps (local, non-destructive)

1. **Confirm 100 applied**: after saving, ask a main session to call `list_agents({})`; expected line `Subagent capacity: running=N, limit=100`. Also the `subagent` tool guidance text should read "concurrency limit ... is 100". No restart needed if HMR live reload succeeds; otherwise restart DSH.
2. **Boundary smoke test (optional, in a scratch session)**: temporarily test capacity with a small value (e.g., 2) and spawn 3 children in one prompt; the third should fail with `subagent limit reached (active child limit: 2)...`; then restore 100. Or spawn 3 test children with prompts like "sleep 30s in bash, then reply DONE" and verify `list_agents` shows running=3, limit=100; finish and verify slots return to 0. (Read-only audit did not change limit or spawn extra test agents.)
3. **Verify inheritance in logs**: for a newly spawned child session, parse `/Users/mrio/.dsh/sessions/<encoded-cwd>/<child>/session.v4.jsonl.zstd` and check its first `model/selection`, first `request/header`, and `request/context` equal the main session's latest header (provider, model, reasoningEffort, maxTokens, contextWindow). Today's logs already show this for 5 children.
4. **Verify user override paths (in a scratch session)**:
   - Switch the main session's model/effort via the model picker, spawn a child, check child header matches new selection; verify an older child still has its previous selection.
   - Optionally set **Default Subagent model** to a different route in Plugins → Subagent, spawn via `subagent` and via `subagent_fork`: spawn should use the default route, fork should still inherit parent (and fork has no route args). Clear it back to "Same as parent agent".
   - Enable "Allow agents to choose models", add routes, call `list_subagent_models` and spawn with an allowed route; then disable again.
5. **Verify title config**: in a new main session, read `session/title-llm-request` from its log; expect route = main header route, `maxTokens: 4096`, `reasoningEffort: "low"` for opencode-go/deepseek-v4.1-flash. Spawn a child and confirm no `session/title-llm-request` event exists for the child.
6. **Verify summary config**: trigger compaction (or inspect a long session's `compaction/start/summary/end` events); check that summary route matches the conversation's answered/header route and note summary `maxTokens`/effort (not directly logged in session events; can be observed via request logs/middleware or staging). Watch for overflow when summary `maxTokens` 65536 exceeds a capped provider's 32000 model maxTokens.
7. **Config sanity**: parse `cordis.patch.yml` YAML (e.g. with `yaml` from the install's node_modules) and inspect the effective `subagent` and `subagent-model-selection-settings` entries after save; confirm no `defaultModel` in the profile/home patch and `maxActiveSubagents` is 100.

---

## Key file index
- Profile: `/Users/mrio/.dsh/profiles/desktop/cordis.patch.yml`, `/Users/mrio/.dsh/profiles/desktop/package.json`, `/Users/mrio/.dsh/cordis.patch.yml`
- Capacity: `@deepseek-ai/dsh-subagent/src/index.ts:188-253`, `src/activation.ts:15-41`, `src/manager.ts:883-986,1171-1221,1240-1305,1370-1404,1426-1491`
- Inheritance: `@deepseek-ai/dsh-subagent/src/child-agent.ts:60-198`, `src/model-selection.ts:13-52`, `@deepseek-ai/dsh-agent/src/model-selection.ts:73-122`, `@deepseek-ai/dsh-agent-loop/src/agent.ts:594-705`, `@deepseek-ai/dsh-api-session-controller/src/agent.ts:439-478`, `src/commands.ts:165-184`, `@deepseek-ai/dsh-agent-default-model/src/index.ts:52-74`
- Tool selection: `@deepseek-ai/dsh-tool-subagent/src/index.ts:86-106,199-208,288-358`, `src/model-selection.ts:90-218`, `src/model-selection-settings.ts:33-70`, `src/preset-selection.ts:66-76`
- Providers/presets: `@deepseek-ai/dsh-subagent-spawn-in-process/src/index.ts:34-46`, `@deepseek-ai/dsh-subagent-fork-in-process/src/index.ts:34-45`, `dsh-base/cordis.patch.yml:90-94,384-425`, `dsh-web-app/cordis.patch.yml:60-64,671-714`, `dsh-web-app/presets/*.patch.yml`, `@deepseek-ai/dsh-agent-preset-registry/src/index.ts:96-101,324-360`
- Title: `@deepseek-ai/dsh-session-title/src/index.ts:138-144,556-613`, `@deepseek-ai/dsh-session-title-llm/src/index.ts:183-195,255-290`, `@deepseek-ai/dsh-session-title-first-prompt-llm/src/index.ts:76-78`, `dsh-base/cordis.patch.yml:60-77`
- Summary: `@deepseek-ai/dsh-compaction-basic/src/index.ts:90-103,181-309`, `src/summarizer.ts:103-158`, `src/config.ts:19-23,75-88,142-217`, `@deepseek-ai/dsh-llm/src/index.ts:907-941,1063-1078`, `@deepseek-ai/dsh-llm-pi-ai/src/adapter.ts:407-480`
- UI: `@deepseek-ai/dsh-client-ui-settings-subagent/src/client/subagent-limits-card-controller.ts:28-48`, `src/client/index.ts:50-92`, `src/client/SubagentModelSelectionFields.tsx:57-60`, `@deepseek-ai/dsh-client-ui-model-selection/src/client/service.ts:76-96`
