# 验证记录（VERIFY）

环境：macOS / DSH **0.4.0-rc.2**，desktop profile（`~/.dsh/profiles/desktop`），会话运行在 Host 内；验证日期 2026-12-30。

> 本文件记录 0.4.0-rc.2 兼容性修复后的验证。DSH 0.3.0-rc.4 时代的历史验证已归档到 [`docs/verification/VERIFY-0.3.0-rc.4.md`](docs/verification/VERIFY-0.3.0-rc.4.md)；`docs/audit/` 也是 0.3.0-rc.4 的历史审计，不作为当前 API 依据。

## 结论速览

| 项目 | 结果 |
| --- | --- |
| 不兼容根因 | 两个本地插件都仍声明 `engines.dsh: ^0.3.0-rc.*`；`dsh-runtime-tuning` 还使用了 0.4 已移除的 `agent/request-error`、已移除的 `compactionRetries`、旧压缩触发公式，以及复制自 0.3 的 preset 插件列表 |
| 自动化测试 | `dsh-runtime-tuning` **27/27** 通过；`dsh-provider-model-limits` **27/27** 通过；两者 `npm run check` 通过 |
| 运行中 Desktop | `include:runtime-tuning` active、`include:llm-retry` disabled、`include:provider-model-limits` active；两个 bundle 均无 compatibility error |
| 配置组合 | 临时 `web` profile（加入本地 `dsh-runtime-tuning`）`--dump-config` 无 patch 错误；5 个 preset 的 `compaction-basic` 全部换为 0.4 配置；`llm-retry` 被禁用 |
| 压缩策略解析 | 用安装版 `dsh-compaction-basic` resolver 校验：272K 路线触发 251808、保留 41600；271K 路线触发 250808、保留 41440；`opencode-go` 保持 550464 / 98560 |
| 真实重试 | headless + 本地 mock：agent 请求失败 2 次，按 5 秒间隔重试并成功；并发 session-title 直接请求通过 `llm/stream` 重试成功；最终输出 `RECOVERED:multi_retry:attempt-5` |
| 额度插件实测 | `state.json` 在重组后更新为当前时间；`a3`、`bigfish` 被识别为 `sub2api`；未出现 HMR 事务错误 |

## 1. 根因与迁移

运行中的 `@deepseek-ai/dsh` 版本为 `0.4.0-rc.2`。

- `dsh-provider-model-limits`：仅版本声明过期。审计 0.4.0-rc.2 安装源码与升级指南后，`llm.listConfigurableProviders`、`settings.describe/mutate`、`credentials.resolve`、`llm/adapters-updated`、`llm/models-updated`、`settings/document-updated`、`hmr.executing.exit` 均仍存在且签名未变；`llm-pi-ai` 的 `providers` 仍为 volatile 设置。将 `engines.dsh` 改为 `^0.4.0-rc.2` 即可。
- `dsh-runtime-tuning`：版本声明过期，同时存在真实接口变化：
  1. `agent/request-error` 在 v0.3.0-rc.4 被 `agent/request-finish` 取代；新 payload 使用 `reason` 与 `config`，且每次尝试都会触发（含成功）。插件改为在 `agent/request-finish` 上仅对 `error` / `aborted` 结束安排重试，成功和 `max-tokens` 截断原样交给下游。
  2. `compaction-basic` 拒绝 `compactionRetries`，并新增 `retainTail`、`quote*`、`minSummaryTokens` 等键；插件改为 `retainTail: true` 保留原 16% 原文尾部，并移除 `compactionRetries`。
  3. 0.4 的压缩压力公式改为 `min(W * thresholdRatio, W - headroomTokens)`，不再扣请求输出上限；插件将 `headroomTokens` 调整为 `20192`（原 12000 输出预留 + 8192 余量）以保持原 251808 / 250808 触发点；`opencode-go` 策略的 `headroomTokens` 改为 `449536` 以保持其 550464 触发点。
  4. 重新运行 `scripts/build-patch.mjs`，从安装版 `dsh-web-app/presets` 重新生成 5 个 preset 覆盖，避免旧 preset 插件列表与 0.4 脱节。
  5. `engines.dsh` 改为 `^0.4.0-rc.2`。

## 2. 自动化测试

```bash
cd /Users/mrio/task/project/dsh-runtime-tuning && npm run check && npm test   # 27 pass
cd /Users/mrio/task/project/dsh-provider-model-limits && npm run check && npm test   # 27 pass
```

新增/更新的断言覆盖：`agent/request-finish` payload、成功结束与 `max-tokens` 截断不进入重试等待、下游压缩恢复优先、0.4 压缩公式与 `retainTail: true`、`compactionRetries` 不存在、5 个 preset 配置一致、摘要输出空间校验。

## 3. 配置与插件状态

运行中 Desktop 经 HMR 重组后的插件状态（2026-12-30）：

- `include:runtime-tuning`：`enabled: true`, `fiberPhase: active`
- `include:llm-retry`：`enabled: false`, `fiberPhase: null`
- `include:provider-model-limits`：`enabled: true`, `fiberPhase: active`
- `dsh-runtime-tuning` bundle：`overrides` 包含 `llm-retry` 与 5 个 preset；无 `error`

完整状态快照：[`docs/verification/desktop-0.4.0-rc.2-plugin-status.json`](docs/verification/desktop-0.4.0-rc.2-plugin-status.json)。

独立临时 `web` profile 的 `--dump-config` 重新组合结果（未触碰运行中的 Desktop 配置）：

- 无 `entry ... not found` 或其他 patch 错误；
- `runtime-tuning` 行配置为 `enabled: true, delayMs: 5000, maxRetries: 1000, enhanceCompactionPrompt: true, summaryReasoning: lowest`；
- 5 个 preset 的 `compaction-basic` 均为 `thresholdRatio: 0.95 / headroomTokens: 20192 / maxTokens: 10000 / retainTail: true / retainRatio: 0.16 / maxOverflowRetries: 2`；
- `opencode-go/deepseek-v4.1-flash` 为 `0.8 / 449536 / 65536 / retainTail: true / 0.16 / maxOverflowRetries: 1`。

配置摘录：[`docs/verification/composed-config-0.4.0-rc.2-excerpt.md`](docs/verification/composed-config-0.4.0-rc.2-excerpt.md)。

用安装版 `dsh-compaction-basic` resolver 解析后的实际值：

| 路由 | 窗口 | 输出预留 | 触发阈值 | 保留尾部 | 摘要上限 | minSummaryTokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `a3/gpt-6.3-astra` | 271000 | 12000 | 250808 | 41440 | 10000 | 10000 |
| `bigfish/deepseek-v4.1-flash` | 272000 | 12000 | 251808 | 41600 | 10000 | 10000 |
| `opencode-go/deepseek-v4.1-flash` | 1000000 | 384000 | 550464 | 98560 | 65536 | 16384 |

## 4. 真实重试实测

方法：在独立 `DSH_HOME=/tmp/dsh-verify-home` 下创建临时 headless profile，链接本地 `dsh-runtime-tuning`，配置本地 mock provider `retry-mock`（`openai-completions`，`http://127.0.0.1:18991/v1`）与 `agent-default-model`；mock 服务复用 `docs/verification/mock-llm-server.py` 的 `multi_retry` 场景（前 4 次请求返回 HTTP 200 SSE 协议层错误，之后成功）。

运行结果（[`headless-0.4.0-rc.2-run.jsonl`](docs/verification/headless-0.4.0-rc.2-run.jsonl)）：

- `sessionId`: `session-6205eefd-4c7d-41fa-bd09-dbdd9417cba3`
- `turn_end: completed`，最终文本 `RECOVERED:multi_retry:attempt-5`

mock 请求时间（[`mock-llm-requests-headless-0.4.0-rc.2.jsonl`](docs/verification/mock-llm-requests-headless-0.4.0-rc.2.jsonl)）：

| 时刻 | 请求 | 说明 |
| --- | --- | --- |
| t0 | attempt 1, 2 | agent 请求 + session-title 直接请求并发 |
| t0 + 5.023s | attempt 3, 4 | 两条路径各重试 1 次 |
| t0 + 10.042s | attempt 5, 6 | agent 成功（attempt 5）；title 成功（attempt 6） |

会话事件（[`headless-0.4.0-rc.2-evidence.json`](docs/verification/headless-0.4.0-rc.2-evidence.json)）证实两条路径：

- **Agent 路径**：`assistant/attempt(error) → llm/retry(retry=1, delayMs=5000) → llm/retry-started`（+5.001s）→ `assistant/attempt(error) → llm/retry(retry=2, delayMs=5000) → llm/retry-started`（+5.000s）→ 成功。`retryId` 在同一步内复用，`mode: "always"`，`policyKey: ["runtime-tuning",5000,1000]`，与 0.4 session v4 的事件关系校验兼容。
- **直接请求路径**：`session/title-llm-request`（`purpose: session-title`）不经过 `agent/request-finish`；失败两次后由 `llm/stream` 内部重试，在 attempt 6 成功写出 `session/title`。该路径不写 `llm/retry` 事件，符合设计。

## 5. `dsh-provider-model-limits` 实测

插件激活后立即执行一次 reconcile，`~/.dsh/profiles/desktop/.dsh-provider-model-limits/state.json` 的 `updatedAt` 更新到验证时刻；`a3`、`bigfish` 被识别为 `sub2api` 并记录成功端点。`gu` 未出现在 state 中（未配置可用凭据或未探测成功），按设计跳过而不阻断。未出现 HMR 嵌套事务或设置写入错误。

## 6. 说明与边界

- 当前 Desktop Host 未重启；通过修改 profile patch 触发 HMR 重组后，两个插件已 active。HMR 文档说明：链接包本身的文件变更会在下一次 profile 重组时替换模块，单独改 `package.json` 不会自动重组，因此本次用 profile patch 变更触发了重组。
- 既有会话保留其启动时的 preset revision；新会话/重启后使用本次 0.4 压缩配置。
- 未启动一个全新的 Desktop GUI 会话做端到端预设挂载；但 preset 覆盖已在临时 `web` profile 中完成组合，配置已用安装版 resolver 校验，且 agent 请求重试在独立 headless 进程里用真实 DSH Host 跑通。
- profile 中原有的 `@local/macfleet-mcp` 仍因源路径 `/Volumes/Data/project/belender处理/macfleet-mcp` 不可解析而报 `missing`；它与这两个插件无关，本次未处理。
- 本次只修复本地 `link:` 包，未改变 release tarball 或插件版本号；若要从 GitHub 重新分发，需重新打包并发布。
