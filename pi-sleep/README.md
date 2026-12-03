# pi-sleep

让 agent 调用 `sleep` 后结束当前轮次，等待指定时间，再自动唤醒继续任务。
等待由后台定时器完成，不占着工具调用，也不需要执行 shell `sleep`。

放在 `~/.pi/agent/extensions/pi-sleep/`，源码入口为根目录的 `index.ts`，
Pi 会通过 `package.json` 中的 `pi.extensions: ["./index.ts"]` 自动发现。
已有会话执行 `/reload` 后生效。运行时无需额外安装依赖，使用 Pi 提供的模块。
基于 Pi 1.6.0 的扩展接口实现并验证。

## Agent 调用

```json
{
  "seconds": 60,
  "message": "检查后台构建是否完成，然后继续处理结果"
}
```

工具名为 `sleep`：

- `seconds`：必填，等待秒数，支持小数，范围 `0.001`～`31536000`（365 天）。
- `message`：可选，醒来后要继续做的事，最多 4000 字符；默认继续之前的任务。

例如直接告诉 agent：“等 5 分钟后检查部署状态”，它可以调用
`sleep({ seconds: 300, message: "检查部署状态并汇报" })`。

`sleep` 必须直接作为该次回复唯一的工具调用。工具返回 `terminate: true`，
Pi 结束当前轮次；到期后插件发送 `sleep-wake` 消息，启动下一轮。
混在其他工具调用里的 sleep 会报错，避免没有真正暂停却显示已进入休眠。
其他扩展要求继续运行、或有排队消息时，Pi 仍可能继续；插件不会强制中断这些工作。

## 手动控制

| 命令 | 用途 |
| --- | --- |
| `/sleep` 或 `/sleep status` | 查看剩余时间和唤醒任务 |
| `/sleep cancel` 或 `/sleep stop` | 取消自动唤醒 |
| `/sleep wake` | 立即提前唤醒（需要 agent 空闲） |

状态栏显示预计唤醒时间。新用户消息、其他来源启动的新任务、当前轮次被中止、
或者 `/tree` 导航都会取消待唤醒任务。每个会话最多保留一个 sleep。

## 会话与运行方式

- 支持持续运行的 TUI、Pi Web / RPC 会话。
- 到期时 agent 仍忙，唤醒会等到 `agent_settled`，期间仍可取消。
- `/reload` 或重新打开同一个会话时，按原定截止时间恢复；已经过期则唤醒一次。
- 切换会话、退出或重载时清除旧实例的定时器，不会唤醒错误的会话。
- fork/clone 得到不同会话 ID，不继承原会话的唤醒任务；历史分支中的旧 sleep 不会因 `/tree` 被重新执行。
- Pi 关闭或系统挂起期间无法执行任务；恢复同一个会话后才能继续。
- CLI `print` / `json` 模式结束当前轮次后会退出，因此拒绝 sleep。
  使用 SDK 的常驻宿主须以 `session.bindExtensions({ mode: "rpc", ... })` 绑定扩展，
  并在销毁会话前发出 `session_shutdown`，或使用 `AgentSessionRuntime` 管理生命周期。

定时消息一经提交便清除待唤醒状态，避免重载重复提交；后续模型请求失败由 Pi 正常处理。
系统忙碌或时钟变化可能使实际唤醒晚于预定时间。

## 验证

开发测试需要 Node.js 22+、`jiti` 以及 Pi 1.6.0+ 的 SDK/AI 模块：

```bash
cd ~/.pi/agent/extensions/pi-sleep
npm test
```

测试覆盖定时、提前唤醒、取消、重载、过期恢复、会话隔离、超长等待、参数校验，
以及真实 `AgentSession` 从结束当前轮次到自动启动下一轮的完整链路。
集成测试使用内置 faux 模型，不需要凭据或模型网络请求。
