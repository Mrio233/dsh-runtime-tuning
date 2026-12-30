# Verification artifacts

本目录保存两轮实测证据：

- **2026-12-30 / DSH 0.4.0-rc.2**：兼容性修复后的当前证据，见下表前 5 项，完整结论见根目录 `VERIFY.md`。
- **2026-12-20 / DSH 0.3.0-rc.4**：历史证据，见下表其余项与 `VERIFY-0.3.0-rc.4.md`；`../audit/*.md` 同样是 0.3 历史审计。

| 文件 | 说明 |
| --- | --- |
| `composed-config-0.4.0-rc.2-excerpt.md` | DSH 0.4.0-rc.2 临时 `web` profile 的组合配置摘录：`llm-retry` 禁用、`runtime-tuning` 行、5 个 preset 的 0.4 压缩配置与 resolver 校验值 |
| `headless-0.4.0-rc.2-run.jsonl` | DSH 0.4.0-rc.2 headless 真实运行输出（`RECOVERED:multi_retry:attempt-5`） |
| `headless-0.4.0-rc.2-evidence.json` | DSH 0.4.0-rc.2 双路径重试事件：agent 两轮 `llm/retry`（同 `retryId`）+ session-title 通过 `llm/stream` 重试成功 |
| `mock-llm-requests-headless-0.4.0-rc.2.jsonl` | DSH 0.4.0-rc.2 headless 运行的 mock 请求日志（attempt 1/2 → +5.02s 3/4 → +10.04s 5/6） |
| `desktop-0.4.0-rc.2-plugin-status.json` | 运行中 Desktop 重组后的 bundle/plugin 状态快照（两个本地插件 active、`llm-retry` disabled、无 compatibility error） |
| `VERIFY-0.3.0-rc.4.md` | 2026-12-20 DSH 0.3.0-rc.4 历史验证记录（已归档） |
| `composed-config-excerpt.md` | 独立新进程 `dsh --dump-config` 的生效配置摘录（llm-retry 禁用、5 个 preset 的 compaction 配置、subagent 100、runtime-tuning 行、模型限额） |
| `live-session-evidence.json` | 14 个 mock 子会话的结构化事件：场景、请求头、`llm/retry`/`llm/retry-started` 延迟与归类、桌面溢出恢复的 compression 事件 |
| `headless-cold-start-evidence.json` | 最终代码冷启动的压缩事件（`compaction/summary maxTokens: 10000`，`session-5153f130`） |
| `headless-multiretry-evidence.json` | 最终代码冷启动的双路径重试事件：agent 两轮 `llm/retry`（同 `retryId`）+ session-title 重试 2 次后成功（`session-13007e67`） |
| `mock-llm-requests-headless-final.jsonl` | 最终代码冷启动 mock 日志：multi_retry 与 overflow 两个场景；摘要 `max_completion_tokens: 10000`、`reasoning_effort: low`、`enhanced: true`，摘要重试间隔 5.011s |
| `mock-llm-requests-headless.jsonl` | 较早一次冷启动溢出恢复日志（保留对照） |
| `mock-llm-requests-desktop-overflow.jsonl` | 桌面旧修订子会话的 mock 请求日志（摘要旧上限 65536；直接路径 5.01s 重试） |
| `mock-llm-server.py` | 本地 mock provider（openai-completions / openai-responses；HTTP 错误、HTTP 200 协议错误、空响应、断流、溢出恢复、工具调用等场景） |
| `desktop-second-instance-boot.log` / `desktop-second-instance-evidence.json` | 隔离的第二 Desktop 实例冷启动证据（真实 Electron Desktop + Host，端口 56024，provider-model-limits state 更新） |
| `../audit/*.md` | 三个独立审计报告（retry / compaction / subagent） |

完整结论与限制见根目录 `VERIFY.md`。
