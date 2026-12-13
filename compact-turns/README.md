# compact-turns

在 Pi 原有的压缩机制上增加一个触发条件。当前上下文中的模型回复达到指定条数时，请求 Pi 自动压缩。默认关闭。安装或更新后执行 `/reload`，也可以重启 Pi。

| 命令 | 效果 |
| --- | --- |
| `/compact-turns 90` | 仅本次会话启用，阈值设为 90 条模型回复 |
| `/compact-turns off` | 关闭本次会话的轮数触发 |
| `/compact-turns global 90` | 所有加载扩展的会话使用 90 条的阈值，各自计数 |
| `/compact-turns global off` | 关闭全局规则 |
| `/compact-turns` 或 `/compact-turns status` | 查看模式和进度，如 `模型回复 76/90` |

阈值支持正整数。服务端限制 100 轮时，可设为 90，给压缩留出余量。

## 如何计数

- 每条成功的模型回复算一轮，包括普通回答（`stop`）和工具调用（`toolUse`）。一条回复并行调用多个工具只算一轮。用户消息、工具结果、错误、中止和截断都不计入。
- 计数取自 Pi 当前分支的上下文。启用规则、恢复会话和 `/tree` 切换分支时，已有的可见回复也计入。设置命令本身不会立即压缩。
- 压缩后按 Pi 实际保留的回复重新计数。若保留了 38 条回复，状态显示 `模型回复 38/90`。摘要里的文字不计入。

## 触发时机与限制

工具执行完毕后，在下一次模型请求前检查轮数。最终回答完成后，在会话空闲时检查。Pi 已经对同一条回复执行、取消或尝试过压缩时，扩展不会紧接着再发起一次。

压缩沿用 Pi 的设置、切分位置和 `session_before_compact` 钩子。`compact-model` 仍可提供摘要。手动 `/compact`、Token 阈值、溢出恢复和重试逻辑保持原样。关闭 Pi 自动压缩时，轮数触发也会暂停。

历史太短、压缩失败或取消时，保留计数，等有新的成功回复后再检查。扩展不会调低 `keepRecentTokens` 或阻止下一次请求。因此，即使达到轮数阈值，也可能因 Pi 无法缩短上下文而触及服务端上限。

工具链中途触发依赖 Pi 1.9 的内部接口 `AgentSession._runAutoCompaction`。如果无法取得当前会话的接口，状态会提示仅支持空闲时触发，此时只在空闲时使用 `ctx.compact()`，以免打断正在运行的工具链。

## 作用范围和记录

单会话设置只保存在内存里。重启、`/reload`、`/new`、`/resume`、`/fork` 或 `/clone` 后按全局设置执行。全局规则优先，生效时清除单会话设置。需要切回单会话模式时，先执行 `/compact-turns global off`，再在需要的会话中设置阈值。

以下文件使用 Pi 的 agent 目录，默认在 `~/.pi/agent/` 下，支持 `PI_CODING_AGENT_DIR`。

- `compact-turns.config.json` 只保存 `globalLimit`，值为正整数或 `null`。各进程在检查轮数和查询状态时重读，无需用会话 ID 匹配规则。
- `compact-turns.log.jsonl` 只记录本扩展发起的压缩，包含时间、会话 ID、检查时机、回复数、阈值和结果，不含对话正文。每次 `trigger` 后记录 `completed`、`skipped`、`cancelled` 或 `failed`。Pi 的自动压缩事件使用 `threshold`，可通过本日志和 `compact-turns` 提示区分触发来源。

## 测试

在本目录运行 `npm test`。测试使用临时 agent 目录和 Pi 的内存会话，不会写入用户配置。
