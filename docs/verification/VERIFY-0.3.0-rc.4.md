# 验证记录（VERIFY）

环境：macOS / DSH **0.3.0-rc.4**，desktop profile（`~/.dsh/profiles/desktop`），会话运行在 Host 内；验证日期 2026-12-20。原始证据在 `docs/verification/`，审计报告在 `docs/audit/`。

## 结论速览

| 项目 | 结果 |
| --- | --- |
| 自动化测试 | runtime-tuning **25/25** 通过（含 4 个策略不变量测试）；dsh-provider-model-limits **27/27** 通过 |
| 配置由运行时加载 | `dsh --dump-config`（独立新进程）显示 `llm-retry` 被 runtime-tuning 禁用、5 个 preset 全部注入压缩配置、`runtime-tuning` 行与 `subagent.maxActiveSubagents: 100` 生效 |
| 模块正常加载 | `plugin_manager`：`include:runtime-tuning` active、`include:llm-retry` disabled、`include:provider-model-limits` active；`docs/verification/composed-config-excerpt.md` |
| 真实失败重试 | 通过本地 mock provider 走真实 DSH Host：未知错误码、`upstream_error`、`gateway_concurrency_limit`、`PI_AI_ERROR`、HTTP 429、HTTP 200 协议层错误、空响应、断流、OpenAI Responses 的 SSE error / response.failed / HTTP 200 JSON error 均自动重试并恢复 |
| 正常文本不误触发 | 正文/JSON 示例包含全部错误词的正常回复只请求 **1 次**，无重试 |
| 固定 5s / 上限 1000 | 线上子会话 `llm/retry` 事件的 `delayMs` 全为 5000；mock 请求时间差 5.00–5.01s；maxRetries=1000 由单元测试覆盖（总尝试 1001） |
| 摘要请求 & 压缩策略 | 冷启动 headless 实测：摘要请求 `max_completion_tokens: 10000`、`reasoning_effort: low`、带保留要求增强、失败后固定 5.01s 重试成功；`compaction/summary` 记录 `maxTokens: 10000` |
| 子智能体并发 | `list_agents` 返回 `limit: 100`；8 个 mock 子智能体并发运行通过；未做 101 路压测 |
| 子智能体继承 | 3 个默认子智能体请求头与父会话完全一致：`opencode-go / deepseek-v4.1-flash / high / 384000` |
| 重启后生效 | 已验证磁盘持久化 + **隔离第二 Desktop 实例冷启动** + **独立 headless 新进程冷启动**（从磁盘加载 bundle 并应用新压缩配置/重试）；**未直接重启**当前正在运行的主实例（见第 6 节） |

## 1. 自动化测试

```bash
cd /Users/mrio/task/project/dsh-runtime-tuning && node --test          # 25 pass
cd /Users/mrio/task/project/dsh-provider-model-limits && node --test   # 27 pass
```

覆盖：未知错误码、`upstream_error`、`gateway_concurrency_limit`、`PI_AI_ERROR`、HTTP 4xx/5xx、空响应、断流、HTTP 200 协议错误、抛异常、aborted finish、正文/代码块/JSON 同名文本不重试、固定 5000ms、1000 次上限、取消/卸载、摘要提示增强、最低推理档、`llm/retry` 事件顺序、同一步多次重试复用 `retryId`、下游恢复优先、恢复专用终止码。

新增 `test/policy.test.js` 对 `cordis.patch.yml` 做不变量校验：5 个 preset 的压缩配置一致；272K 模型正常摘要最坏 `221232`、溢出恢复最坏 `271024`；271K 模型为 `220392` / `270024`；`opencode-go` 为 `518464` / `682560`（1M 窗口）；均不超过各自窗口，且摘要输出上限 + 指令预算（1024 tokens）≤ 请求输出预留（12K/384K）。

## 2. 运行时加载与配置树

```bash
# 用 profile 副本（不触碰正在运行的 Host）：
DSH_HOME=/tmp/dsh-verify-home dsh --profile verify --dump-config
```

关键结果（完整摘录：`docs/verification/composed-config-excerpt.md`）：

- `llm-retry`：`patched by dsh-runtime-tuning`，`disabled: true`。
- `preset-standard/chat/ptc/minimal/cordis`：全部为运行时副本；每个预设内的 `compaction-basic` 都是
  `thresholdRatio: 0.95 / headroomTokens: 8192 / maxTokens: 10000 / retainRatio: 0.16 / compactionRetries: 2 / maxOverflowRetries: 2`，并保留 `opencode-go/deepseek-v4.1-flash` 的 0.8 / 65536 策略。
- `runtime-tuning` 行：`enabled: true, delayMs: 5000, maxRetries: 1000, enhanceCompactionPrompt: true, summaryReasoning: lowest`。
- `subagent.config.maxActiveSubagents: 100`；`subagent-model-selection-settings`：`enabled: false, allowedModels: []`（不设 `defaultModel`）。
- `llm-pi-ai` 生效模型：`gpt/*`、`pojia`、`pojia-codex` 为 `272000 / 12000`，`a3` 为 `271000 / 12000`，`opencode-go` 保持 `1000000 / 384000`。
- `plugin_manager` 状态：`include:runtime-tuning active`、`include:llm-retry enabled=false`、`include:provider-model-limits active`；bundle 的 `overrides` 列出 `llm-retry` 与 5 个 preset。

## 3. 真实请求重试实测（agent loop / 子智能体）

方法：本地 `127.0.0.1:18991` mock（脚本：`docs/verification/mock-llm-server.py`），临时在 profile 添加 `retry-mock`（openai-completions）与 `retry-mock-resp`（openai-responses）provider，并临时开启 `allowedModels`；通过 DSH 真实 `subagent` 工具（走 agent loop + `agent/request-error`）发起请求；测完已移除临时 provider/allowlist。

| 场景 | 注入失败 | DSH 归类 | 实测结果 |
| --- | --- | --- | --- |
| `unknown_code` | HTTP 500，未知错误码 `SOMETHING_UNKNOWN_XYZ` | `SERVER` | 5.00s 后重试成功 |
| `upstream_error` | HTTP 200 SSE data 内 error 对象（`upstream_error`） | `PI_AI_ERROR` | 5.00s 后重试成功 |
| `gateway_concurrency_limit` | HTTP 200 SSE data 内 error 对象（`gateway_concurrency_limit`） | `PI_AI_ERROR` | 5.00s 后重试成功 |
| `pi_ai_error` | HTTP 200 SSE `event: error`（`PI_AI_ERROR`） | `PI_AI_ERROR` | 5.00s 后重试成功 |
| `protocol_error` | HTTP 200 JSON error body（协议层错误） | `TRANSPORT` | 5.00s 后重试成功 |
| `http_429` | HTTP 429 | `RATE_LIMIT` | 5.00s 后重试成功 |
| `empty_response` | HTTP 200，空内容 + stop | `EMPTY_RESPONSE` | 5.00s 后重试成功 |
| `truncated_stream` | HTTP 200，SSE 中途断开、无终止 finish | `TRANSPORT` | 5.00s 后重试成功 |
| `resp_protocol` | Responses HTTP 200 SSE `error` 事件 | `PI_AI_ERROR` | 5.00s 后重试成功 |
| `resp_failed` | Responses HTTP 200 SSE `response.failed` | `PI_AI_ERROR` | 5.00s 后重试成功 |
| `resp_200_json_error` | Responses HTTP 200 JSON error body | `TRANSPORT` | 5.00s 后重试成功 |
| `normal`（completions/responses） | 无失败；正文包含 `upstream_error gateway_concurrency_limit PI_AI_ERROR {"error":...}` | — | **仅 1 次请求**，原样返回正文，无重试 |

结构化证据：`docs/verification/live-session-evidence.json`（从子会话事件提取）。事件顺序固定为：

`assistant/attempt → llm/retry → llm/retry-started → assistant/message → step/end`

`llm/retry` 的 `mode: "always"`、`policyKey: ["runtime-tuning",5000,1000]`、`delayMs: 5000`，与内置 UI/token-meter 兼容；失败尝试的部分输出不会进入下一次尝试（请求级缓冲）。

## 4. 摘要路径、压缩与溢出恢复

### 4.1 旧预设修订（当前长会话的既存子智能体）

桌面会话在安装 runtime-tuning **之前**启动，按 DSH 规则保留旧 preset revision；其子智能体也继承旧修订，所以其摘要请求为旧默认 `max_tokens: 65536`，但由 runtime-tuning 直接路径接管：

- 先由 `compaction-basic` 处理 `CONTEXT_WINDOW_EXCEEDED`；`agent/request-error` 中 runtime-tuning 先调用下游，下游返回 `{kind:'retry'}` 时立即放行，不额外等 5s。
- 摘要请求（`purpose: compaction`）第一次失败（HTTP 200 JSON error body）→ runtime-tuning 在 `llm/stream` 中固定 5.01s 后重试成功；`reasoning_effort: low`；提示词带 `ADDITIONAL CHECKPOINT RETENTION REQUIREMENTS`。
- 子会话 `compaction/summary` maxTokens=65536（旧修订），`compaction/end` 后 step 重试成功，`turn/end completed`。证据：`live-session-evidence.json` 中 `d889dbbf…`。

这说明：直接路径重试、摘要增强、最低推理档、溢出恢复与下游优先逻辑在真实 Host 生效。

### 4.2 最终代码冷启动复测（agent + session-title 双路径重试）

在最终代码（含 retryId 复用、移除未用字段）上，用独立 headless 新进程重跑：

- 场景：前 2 轮正常请求全部失败（HTTP 200 SSE `gateway_concurrency_limit` 错误对象），第 3 轮成功；headless 同时发出 **agent 请求** 与 **session-title 直接请求**。
- mock 时间：`t0`（attempt 1/2 均失败）→ `+5.02s`（attempt 3/4 均失败）→ `+10.02s`（attempt 5/6 成功）。
- agent 会话（`session-13007e67…`）：`llm/retry retry=1 delayMs=5000` → `llm/retry-started`（+5.004s）→ `llm/retry retry=2 delayMs=5000`（同一 `retryId`）→ `llm/retry-started`（+5.001s）→ `turn/end completed`；最终输出 `RECOVERED:multi_retry:attempt-5`。
- session-title 直接路径：`session/title-llm-request` 后最终 `session/title` 由 provider 返回 `RECOVERED:multi_retry:attempt-6`，证明 **title 直接请求同样重试 2 次并成功**（该路径不写 agent 的 `llm/retry` 事件，仅内部重试）。
- 证据：`docs/verification/headless-multiretry-evidence.json`、`docs/verification/mock-llm-requests-headless-final.jsonl`。

### 4.3 新配置冷启动（目标压缩策略）

在一个**全新的独立 headless profile**（独立 `DSH_HOME`，从磁盘加载同一 `dsh-runtime-tuning` 链接包）中，以目标压缩配置（`thresholdRatio: 0.95, headroomTokens: 8192, maxTokens: 10000, retainRatio: 0.16, compactionRetries: 2, maxOverflowRetries: 2`）冷启动运行真实 agent loop + 溢出恢复：

- 摘要请求：`max_completion_tokens: 10000`、`reasoning_effort: low`、`enhanced: true`（保留要求已注入）。
- 摘要第 1 次失败（HTTP 200 JSON error body）→ **5.011s** 后第 2 次成功（最终代码复测）。
- 子会话事件：`compaction/start → compaction/summary{maxTokens: 10000, provider: retry-mock, model: mock-llm} → compaction/end → turn/end completed`。
- 原始证据：`docs/verification/mock-llm-requests-headless-final.jsonl`、`headless-cold-start-evidence.json`（`session-5153f130…`）。

阈值计算（目标模型）：
- 272000 窗口、输出预留 12000、headroom 8192：`min(272000*0.95, 272000-12000-8192) = 251808`（约 252K；a3 的 271000 窗口为 `250808`）。
- 保留：`floor((272000-12000)*0.16) = 41600`；摘要提示词约 211K + 摘要输出上限 10K ≈ 221K < 272K；溢出恢复最坏约 `260K + 指令 + 10K ≈ 270.5K` < 272K。
- 额外余量：`headroomTokens 8192` 用于吸收 token-meter 对 CJK 的低估（CJK 4 chars/token 启发式）。

## 5. 子智能体并发与继承

- 修改 profile 后 `list_agents` 立即返回 `limit: 100`（`running` 随任务变化）。
- 8 个 mock 子智能体并发运行并全部成功（上限 100，非 20）；未做 100+ 压力测试。
- 默认继承：`subagent-model-selection-settings` 未设 `defaultModel`；三个 teammates 子会话请求头与父会话一致（`opencode-go / deepseek-v4.1-flash / high / 384000`）。
- 显式路由：临时开启 `allowedModels` 后，`subagent` 的 `provider/model` 覆盖生效；恢复 `enabled: false` 后，显式路由按 DSH 规则仅允许父路由，默认继承不变。若要允许 Agent 选择其他模型，需用户在设置中启用并加入 allowlist。

## 6. 重启与持久化

已验证：
1. **隔离的第二 Desktop 实例冷启动**：用 `DSH_HOME=/tmp/dsh-second-home`、profile 副本、独立 `--user-data-dir` 与独立端口启动真实的第二个 Electron Desktop 实例（不触碰当前 PID 84080；启动后已关闭）。Host 子进程正常拉起并加载 desktop profile；`dsh-provider-model-limits` 的 `state.json` 在启动后更新为 4 个命中 provider；当前实例不受影响。证据：`docs/verification/desktop-second-instance-boot.log`、`desktop-second-instance-evidence.json`。
2. bundle 已写入 profile：`~/.dsh/profiles/desktop/package.json` 的 dependencies（`link:/Users/mrio/task/project/dsh-runtime-tuning`）与 bundles，`pnpm-lock.yaml`、`node_modules/dsh-runtime-tuning` 链接；
3. 独立新进程 `--dump-config` 从磁盘重组出全部生效配置（见第 2 节）；
4. 独立 headless 新进程冷启动后，插件激活、`llm-retry` 被禁用、新压缩配置与固定 5s 重试均生效（见 4.2）；
5. 通过 HMR/重载后当前 Host 已切换：runtime-tuning active、llm-retry disabled、list_agents limit=100、provider 限额 12000。

**未执行**：直接重启当前正在运行的主实例（PID 84080，本会话所在 Host）。本次任务会话运行在其内，重启会中断本回合、无法交付最终结果，因此没有贸然重启；已用隔离的第二 Desktop 实例冷启动、独立 headless 新进程与独立 `--dump-config` 进程验证同一份磁盘配置的冷启动加载。按 DSH 规则：

- 重启后，新启动的 Host 会从相同的 profile 文件加载 runtime-tuning 与 5 个 preset 覆盖；**新会话/重启后恢复的会话**使用新压缩策略（251,808 触发 / 摘要 10,000）。
- 重启前已经存在的长会话保留其启动时的旧 preset revision（桌面实测旧修订摘要上限为 65536）；这不是配置未加载，而是 DSH 的 revision 隔离规则。重启或新建会话后即生效。

重启后人工复核（约 1 分钟）：
1. 打开 Settings → Plugins：`dsh-runtime-tuning` 启用、`llm-retry` 禁用；`dsh-provider-model-limits` 启用；
2. 新建一个会话；`list_agents` 应显示 `limit: 100`（新会话工具提示也应为 100）；
3. 新建会话（新 preset）触发一次压缩，或查看压缩事件/摘要请求，应看到 `threshold` 对应 251,808、摘要 `max_tokens: 10000`；
4. 发一条普通消息确认模型路由/响应正常（默认 `opencode-go / deepseek-v4.1-flash / high`）。

## 7. 说明与边界

- 未启动真实 100 个子智能体做上限压测；DSH 管理器按 root tree 令牌池限制，schema/管理器逻辑经审计与 `limit: 100` 实测。
- 恢复专用终止码：`CONTEXT_WINDOW_EXCEEDED`、`IMAGE_OFFLOAD_REQUIRED` 先交给压缩/图片卸载恢复；下游拒绝时不再盲目重试同一超限请求；`NO_ADAPTER` 视为本地路由缺失。其它错误全部重试（无 `retryableCodes` 白名单）。
- 未在 100 次重试耗尽上做线上长跑（约 83 分钟）；由单元测试验证精确上限与固定延迟。
- 实际 GUI 重启的最终确认依赖用户重启会话（见第 6 节）；磁盘与冷启动验证均已通过。