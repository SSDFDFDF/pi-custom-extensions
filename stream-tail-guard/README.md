# stream-tail-guard

在模型已经发出完整协议终止事件、网关却不结束 HTTP 响应体时，关闭响应体，让 Pi 按原流程完成这一轮。

守卫只结束传输。成功、工具参数校验、截断、provider 错误与用户取消均由 Pi 适配器和 agent loop 判定。扩展不会把 `error/aborted` 消息改成 `stop/toolUse`。

## 工作方式

每个活跃对话请求经过会话级 middleware：沿用当前 provider、认证、请求字段和已有 `fetch`，根据实际 `model.api` 包装 SSE 响应。不注册或注销 provider，不读取 `models.json`，也不会替换 `client-mimic` 等 provider wrapper。

默认仅处理完整的协议终止事件，不设置基于 finish reason 的关闭定时器：

| API | 默认收尾条件 |
|---|---|
| `openai-responses` | 有效 JSON 的 `response.completed`、`response.incomplete`、`response.failed`、`error` |
| `openai-completions` | `data: [DONE]` |
| `anthropic-messages` | event 名和 JSON 一致的 `message_stop` / `error` |
| `google-generative-ai` | 明确的 prompt 级 block；普通完成默认等待自然 EOF |

终止事件完整转发后关闭 body、取消上游 reader，**不取消 agent 或请求信号**。失败终止事件仍由适配器判为失败；`[DONE]` 也不会补出缺失的 `finish_reason`。

解析器按字节增量处理 LF、CRLF、CR 和 UTF-8，支持多行 data。硬终止只转发到准确事件边界，同一网络块中其后的半条事件不会进入 SDK。Gemini 等待 SDK 可消费的完整分隔符，CRLF 的最后一个 LF 跨块到达时也会保留；遇到 SDK 不支持的混合边界，本请求停止主动识别并透传。超出 `maxEventBytes` 同样永久退回透传，避免丢数据或把尾巴当成新事件。观测回调抛错不会中断清理。

适配器提前返回或 hook 抛错时，请求结束清理会取消遗留的 HTTP reader、释放锁和守卫监听器，即使扩展已经卸载。此清理不取消逻辑请求或 agent 信号，也不等待可能挂起的上游 cancel。

## 尾部等待

少数网关会发送有效的 `finish_reason` / `finishReason`，但不发送 DONE 或 EOF。可为指定 provider 开启尾部等待：

```text
/stream-guard tail my-provider 1500 10000
/stream-guard tail my-provider off
```

参数分别为等待上游读取的空闲时间和累计等待上限。只适用于 Chat / Gemini，默认全部关闭。

- 空字符串、非字符串、多候选结束不启动等待。
- usage-only 不能单独证明完成，也不会立即关闭响应。
- 下游暂停、异步 provider hook 的耗时不计入网络等待。
- 已收到半条尾部事件时不会强行关闭，避免制造 JSON 截断错误；此时由原有超时/watchdog 处理。
- 有效 finish 后出现新的输出、重复 finish、未知事件或错误，停止本次软收尾。
- 等待到期后尚未到达的 usage 或 provider 错误可能缺失，因此只对确定需要的 provider 开启。有限等待无法区分极慢尾部和永久挂起。

没有有效 finish reason 的提前 EOF 保留为错误。不要用放宽消息成功条件的方法掩盖 `Stream ended without finish_reason`。

## 与 kun-retry 配合

两个扩展使用同一 [请求集成层](../shared/request-runtime.ts) 与 [取消控制](../shared/request-control.ts)。每次请求创建独立子 AbortController，watchdog 只取消该请求；父级 agent 信号保持有效，后续重试使用新的请求信号。

用户取消沿父信号向下传播，始终优先。超时、失败和空答案由 `kun-retry` 分类；守卫不修改最终消息，因此不再依赖两个扩展的装载顺序来修复状态。

`kun-retry` 可以独立使用请求级取消。两个扩展都依赖此工作区的 `shared/` 目录；复制部署时需一并保留。

## 配置

路径：`~/.pi/agent/stream-tail-guard.config.json`，也遵循 `PI_CODING_AGENT_DIR`。

```json
{
  "enabled": true,
  "apis": ["openai-responses", "openai-completions", "anthropic-messages", "google-generative-ai"],
  "providers": [],
  "skipProviders": [],
  "tailProviders": {},
  "maxEventBytes": 8388608,
  "notify": false
}
```

- `providers: []` 允许所有进入当前会话请求路径的 provider；`skipProviders` 明确排除指定 provider。
- `apis: []` 不保护任何 API。协议按实际请求模型选择，支持同 provider 下不同 API 模型。
- `tailProviders` 为 provider ID 到 `{ "idleMs": 1500, "maxMs": 10000 }` 的映射。
- `maxEventBytes` 默认 8MiB，限制解析器检查一个事件时的内存。范围 1KiB–64MiB。
- 配置严格校验，拒绝未知字段。启动配置损坏时保护关闭并报告原因；reload 失败保留上次有效配置，绝不静默扩大保护范围。
- 保存使用同目录临时文件和原子 rename。运行中请求固定使用开始时的策略，命令只影响后续请求。

本版没有旧消息修复、旧 `graceMs` 或旧配置的迁移逻辑。

## 命令与诊断

```text
/stream-guard status
/stream-guard on
/stream-guard off
/stream-guard notify on|off
/stream-guard tail <provider> off|<idleMs> [maxMs]
/stream-guard trace
/stream-guard trace clear
/stream-guard reload
```

`on/off/reload` 只更新策略，不修改 provider 注册。`trace clear` 只清空当前内存列表，不删除历史会话记录。

每个受保护请求写入 `stream_tail_guard_request` 自定义会话条目，包含请求 ID、provider/API/model、耗时、最终 stop reason 和传输诊断。不保存提示词、回答全文、工具参数、密钥或上游错误正文。`/stream-guard trace` 显示最近 40 个请求，状态页提供累计计数。

| 字段 | 含义 |
|---|---|
| `httpAttempts` / `lastHttpStatus` | 经过注入 fetch 的调用次数、最近一次 HTTP 响应状态 |
| `transport.reason` | `terminal` 协议终止、`tail-idle` 显式尾部等待到期、`eof` 自然 EOF、`upstream-error` 传输异常、`cancelled` 取消或适配器提前退出后的清理 |
| `cancellationSource` | `user` 父信号取消、`watchdog` 请求子信号取消、`adapter` 消费方取消或适配器结束后的传输清理；用户取消优先 |
| `transport.events` | 已检查的完整 SSE 事件数量 |
| `transport.invalidFinishReasons` | 已观察到的空或非法 finish reason 数量 |
| `transport.pendingEvent` | 结束时是否存在未完成事件或待补齐的 Gemini CRLF |
| `transport.inspectionDisabled` | 超过事件大小上限或遇到不支持的边界后，停止主动检查的原因 |

如果显示 `HTTP guard not observed`，表示未观察到受保护的 SSE body；例如自定义 provider 没有使用传入的 fetch，或返回了非 SSE/HTTP 错误。不能把 middleware 已绑定等同于所有请求均已拦截。

## 范围与宿主契约

当前集成已针对 Pi 1.7.0 测试。通过 `_bindExtensionCore` 捕获会话，并在对应 `ModelRuntime.streamSimple` 路径组合 middleware；保留 `agent.streamFunction` 的函数身份，避免改变摘要认证逻辑。

归属同时要求 SessionManager 对象、当前 agent 信号、payload hook 函数相符。共享 runtime 的多个会话独立匹配；无法识别、歧义或已被外部替换的请求路径保持原状并报告未绑定。卸载只撤销自己的 wrapper/策略，保留后来者的包装。

保护范围是活跃主对话、工具后续轮和 agent 重试。压缩/分支摘要、cache warming、扩展直接发起的独立模型调用保持原有路径；这些请求的取消信号不纳入主对话 watchdog。WebSocket 和不支持注入 fetch 的自定义传输不在 SSE 守卫范围。

这是隔离在 `shared/request-runtime.ts` 的 SDK 适配，不是 Pi 的公开 transport middleware API。宿主升级后需运行真实 SDK 回归确认契约。

## 验证

```bash
cd ~/.pi/agent/extensions/stream-tail-guard
npm test
npm run check
```

测试覆盖字节切块/CRLF/UTF-8、协议准入、超限退回、取消/错误/观测回调、尾部等待与背压；真实四协议适配器与工具执行；真实 ModelRuntime / AgentSession 的认证、provider 包装、混合 API、多会话、重载和卸载；与 kun-retry 的两种装载顺序。

所有回归使用合成数据及临时配置，provider 网络由本地流或 loopback HTTP 替代。验证前请安装开发依赖并保留 `../tools/test-ts.mjs`。测试优先使用本包的 jiti 和 SDK，`npm run check` 使用 esbuild 做语法检查，无需 Node 内置 TypeScript 支持。严格类型检查使用 `tsconfig.json` 和本机 SDK 类型链接。
