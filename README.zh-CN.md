# dsh-runtime-tuning

一个 DeepSeek Harness（DSH）Host 插件/配置包：统一修正 DSH 的**模型请求重试**、**上下文压缩策略**与**子智能体并发/继承默认值**，并适配 DSH 0.4.0-rc.2。

## 安装

在 DSH 的 **插件** 页点击 **添加插件**，输入 `https://github.com/Mrio233/dsh-runtime-tuning`（或 `github:Mrio233/dsh-runtime-tuning`），安装后启用 `dsh-runtime-tuning`。

也可以直接使用 release tarball：

```text
https://github.com/Mrio233/dsh-runtime-tuning/releases/download/v0.1.1/dsh-runtime-tuning-0.1.1.tgz
```

本地开发：`dsh plugin --profile desktop add link:/path/to/dsh-runtime-tuning`。

配套的供应商限额插件：[dsh-provider-model-limits](https://github.com/Mrio233/dsh-provider-model-limits)（命中 Sub2API/NewAPI 时写入 272K / 12000 上限；本包负责压缩策略与通用重试）。

## 它解决什么

1. **所有真实模型请求失败固定重试**：每 5 秒重试一次、最多 1000 次（共 1001 次请求尝试），不使用指数退避、随机抖动、`retryPolicy` 或任何 `retryableCodes` 白名单。
   - 主会话、子智能体、agent-team 成员：通过 `agent/request-finish` 重试；每次重试写入 `llm/retry` / `llm/retry-started` 事件（沿用内置 UI/用量统计格式）。成功结束和 `max-tokens` 截断会原样交给下游，避免抢走 `compaction-basic` 自己的重发恢复。
   - 直接请求（上下文摘要、会话标题、auto-review、timeline 报告）：通过 `llm/stream` 重试；每次尝试缓冲整段输出，失败尝试的片段不会泄漏到下一次。
   - 覆盖 HTTP 4xx/5xx、并发/限流、网络中断、连接断开、超时、空响应、异常断流、服务端错误、非标准错误结构、未知错误码、`upstream_error`、`gateway_concurrency_limit`、`PI_AI_ERROR`，以及 HTTP 200 响应中由适配器暴露的协议层错误（error finish / 抛出的适配器异常）。
   - **不扫描模型正文**：只检查结构化结果（抛出的异常、`finish.reason.kind === 'error' | 'aborted'`、缺少终止 finish 的断流）。回复正文、代码块、Markdown、JSON 示例里的同名文本不会触发重试。
   - 手动停止/会话取消通过 `AbortSignal` 立即中断等待；插件卸载/应用退出通过生命周期信号取消重试等待。
   - 特殊终止项：`CONTEXT_WINDOW_EXCEEDED` 和 `IMAGE_OFFLOAD_REQUIRED` 先由 `compaction-basic` / `image-offload` 处理；下游拒绝恢复时不再盲目重试同一超限请求；`NO_ADAPTER` 是本地路由缺失而非真实请求失败。其它错误一律重试。
   - 禁用内置 `dsh-llm-retry`（其 `normal` 模式有错误码白名单、`always` 模式为无上限指数退避）。`llm-pi-ai` 已向 pi-ai SDK 传 `maxRetries: 0`；DeepSeek 原生适配器没有模型请求内部重试。

2. **仅对命中的 Sub2API/NewAPI 供应商收紧 272K，并约 256K 提前压缩**：
   - `dsh-provider-model-limits` 仍只改写命中供应商（`gpt`、`pojia`、`pojia-codex`、`a3` 等），`opencode-go` 等未命中渠道保持原窗口与输出上限。
   - 命中模型：`contextWindow` 不超过 272000；`maxTokens: 12000`。
   - 本包覆盖全部 5 个内置 agent preset（standard/chat/ptc/minimal/cordis）的 `compaction-basic` 配置：
     - `thresholdRatio: 0.95`、`headroomTokens: 20192`、`maxTokens: 10000`（摘要输出）、`retainTail: true`、`retainRatio: 0.16`、`maxOverflowRetries: 2`。
     - DSH 0.4 计算压力触发阈值时不再扣除请求输出上限，因此 `headroomTokens` 承载原来的 12,000 tokens 输出预留 + 8,192 tokens 安全余量。272000 窗口 → 触发阈值 `min(272000*0.95, 272000-20192) = 251808` tokens（约 252K）；271000 窗口 → `250808`。
     - 压缩保留最近 16%（272K 窗口约 41,600 tokens）原文；摘要输出最多 10,000 tokens；摘要请求提示词 + 输出最大约 220K（常规压缩）或约 270K（溢出恢复极端情形），均小于 272K；压缩后总量约 52K。
     - 在 `llm/stream` 中为 `purpose: 'compaction'` 追加保留要求：当前目标/用户约束、关键决策、工具结果与已验证事实、已完成内容、执行进度、后续步骤，并合并之前摘要中的有效事实；只改最后一条指令，保留前缀缓存。
     - 摘要请求沿用会话当前 provider/model；默认改用该模型支持的最低推理强度（优先 `off`，否则最低档），避免隐藏思考吃光摘要输出预算；`summaryReasoning: inherit` 可恢复继承。
     - `opencode-go/deepseek-v4.1-flash` 通过 `modelPolicies` 保持原压缩策略（`thresholdRatio: 0.8`、`headroomTokens: 449536`、`maxTokens: 65536`、`retainTail: true`、`retainRatio: 0.16`），保持其 550,464 tokens 触发点，不套用 252K 触发。

3. **子智能体**：
   - `subagent.maxActiveSubagents: 100`（每个根 Agent 树共享；主会话与所有子智能体/agent-team 成员共用该池）。
   - `subagent-model-selection-settings` 不设置 `defaultModel`（= 与父 Agent 相同），保持 `enabled: false`；子智能体默认继承主会话当前 provider/model/reasoningEffort/maxTokens。
   - 注意 DSH 语义：`enabled: false` 时，显式路由只允许与父路由相同；若希望允许 Agent 在委派时选择其他模型，需要在设置中启用 `subagent-model-selection-settings` 并把路由加入 `allowedModels`（这是用户显式授权，默认不放开）。
   - 已验证：三个默认子智能体（未传路由）请求头与父会话完全一致（`opencode-go / deepseek-v4.1-flash / high / 384000`）。

## 配置

profile `cordis.patch.yml`：

- 必需：`subagent.maxActiveSubagents: 100`；可选显式写入 `subagent-model-selection-settings: { enabled: false, allowedModels: [] }` 以锁定默认继承。
- 本插件的 `runtime-tuning` 行由 `cordis.patch.yml` 的 bundle patch 插入，可调：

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

- 不要只停用 `runtime-tuning` 而保留 `llm-retry` 的禁用行；两者由同一个 bundle patch 管理。若停用整个 bundle，请同时恢复 `llm-retry`。

## 验证

`cd dsh-runtime-tuning && npm test`：覆盖固定 5s/1000 次重试、未知错误码、`upstream_error`、`gateway_concurrency_limit`、`PI_AI_ERROR`、HTTP 状态、空响应、断流、HTTP 200 协议错误、正常正文不误触发、取消/退出、摘要保留指令、摘要推理档位、`llm/retry` 事件顺序与恢复专用终止项。

运行时验证见仓库 `VERIFY.md`（安装、mock provider 实测、重启持久化、压缩阈值与并发策略）。

在 DSH 0.4.0-rc.2 上也已实测：`include:runtime-tuning` active、`include:llm-retry` disabled、5 个 preset 覆盖全部成功组合；真实 headless 运行中，失败的 agent 请求按 5 秒间隔重试 2 次（写入 `llm/retry` 事件），并发的 session-title 直接请求也通过 `llm/stream` 重试成功。

## 已知边界

- 直接请求按 `options.purpose` 识别；DSH 0.4.0-rc.2 当前直接调用方（compaction、session-title、auto-review、timeline-report、translation）均带 purpose。
- 预设覆盖复制了 DSH 0.4.0-rc.2 的完整 preset 插件列表；升级 DSH 后需要重新生成 `cordis.patch.yml`（见 `scripts/build-patch.mjs`）。
- 触发点实际为 251,808 tokens（约 252K，而非精确 256K）：`headroomTokens: 20192` 承载 12K 请求输出预留 + 8K 安全余量；调整它会一一对应地移动触发点，并须保证仍给 `minSummaryTokens` 留足空间。
- 不设置 `agentOptions`/`defaultModel`；也不要设置 `subagent-model-selection-settings.enabled: true`，除非确实想让 Agent 选择其他模型。
- 既有会话保留启动时的 preset 版本；重启或新建会话后使用新压缩策略。
- CJK 文本的 token 估算偏乐观；保留的 8,192 tokens 余量覆盖常规情况，极端超长中文输入可能触发一次溢出恢复。若**单条消息**本身超过 272K，或实际 token 远超估算导致溢出恢复的摘要提示词本身仍超窗，DSH 会 fail-closed（摘要失败、保留原始错误），不会无限重试同一超限请求。
- 通过 Web UI 修改 agent preset 会写入 profile 覆盖行，可能替代本包对 preset 的覆盖；修改后请确认 `compaction-basic` 仍保留 0.95 / 20192 / 10000 / `retainTail: true` / 0.16，或删除该 profile 覆盖重新生成本包 patch。
- 摘要请求的推理档位默认取最低；如设置 `summaryReasoning: inherit`，高推理模型的摘要输出预算可能更紧。
- 重试覆盖所有真实请求失败，但受 DSH 单次流空闲超时（如 pi-ai 300s）和会话取消信号约束。
