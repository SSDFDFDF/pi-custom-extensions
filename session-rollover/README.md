# session-rollover

命中 `jcpx-tmp` 的两类会话上限错误时，自动更换远端会话标识并接续当前任务。**默认关闭**。

- `/rollover on`：只在当前会话启用。
- `/rollover` 或 `/rollover status`：查看状态。
- `/rollover off`：恢复原有重试策略。重载、新建、恢复或 fork 会话后也默认关闭。

## 命中条件

只有同时满足以下全部条件才会动作：

- 助手错误的 provider 是 `jcpx-tmp`
- HTTP 状态是 400
- JSON 里的 `code` 和 `type` 都是 `invalid_request_error`
- `message` 与下面之一完全一致

```
本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）
当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）
```

其他错误（包括数字略有不同的同类文案）一律交给原有插件处理。

## 动作顺序

1. **先轮换远端会话标识**。通过 `client-mimic` 发布的共享服务换取一套全新的、彼此独立的 root 标识：session、thread、window、claude session、device、installation 全部重新生成，不继承父会话；profile 和会话配置保持不变。轮换在压缩之前完成，所以压缩请求本身也用新标识，不会和已经过长的旧远端会话并在一起。
2. **确认是否真的到达上限**：
   - 上下文上限错误：直接判定为已到达。
   - 调用上限错误：当前标识下成功调用数达到 `callLimit`，或本地估算上下文达到 `compactAtTokens`，判定为已到达。
3. **已到达**：`ctx.compact()` 先终止当前运行，再做一次真实的摘要压缩，完成后发送一条接续语继续任务。压缩失败或被取消则停止，不接续。
4. **未到达**：保留网关原始错误，只追加“已轮换，请重试一次”的提示，交给 Pi 原生重试。失败的那次尝试由 Pi 自己从上下文里剔除，等于从中断处继续。

## 终止条件

- 同一次用户请求内最多接续 `maxContinuations` 次（默认 3）。达到后停止，并且不会把错误交还给 `kun-retry` 的无限重试。
- 轮换失败（例如 `client-mimic` 未安装或存储写入失败）时停止并报错，不会用旧标识重试。
- 压缩失败或被取消时停止。
- 用户主动取消时不动作。
- `/rollover off`、`/reload`、切换会话后立即失效。

## 配置

可选文件 `~/.pi/agent/session-rollover.config.json`，只读，缺失或损坏时使用默认值，不会在启动时自动创建：

```json
{
  "callLimit": 100,
  "compactAtTokens": 240000,
  "maxContinuations": 3,
  "continuePrompt": "（系统提示：远端会话已更换……）",
  "notify": true
}
```

## 与其他插件的关系

- 不新开 Pi 会话，不安装请求中间件，不接管压缩实现，不修改 `client-mimic` 的 profile。
- 需要 `client-mimic` 提供会话标识轮换；版本过旧、不支持轮换时会明确报错并停止。
- 需要同时重载新版 `kun-retry`（若使用）。开关通过 Pi 事件总线按 sessionManager 对象同步，两边用同一份识别规则，不依赖加载顺序。
- 未启用时，这两类错误完全沿用原有策略，包括 `kun-retry` 的 nl 模式。

## 测试

```
npm install
npm run check
npm test
```

`test/logic.test.mjs` 覆盖识别规则与决策分支。`test/sdk.test.mjs` 使用真实 Pi SDK、临时配置和模拟 provider，验证插件加载顺序、轮换、压缩、接续、终止条件和会话隔离；它依赖完整仓库下的同级插件，并禁用外部网络。
