# session-rollover

**默认关闭，不限端点和 provider。** 命中会话上限后，更换远端会话标识，再根据上限类型和本地计数选择原生重试或压缩后接续。命中凭据拦截时只对本轮出站上下文脱敏，不更换标识、不压缩。两条路径共用当前恢复预算；成功返回有效文本或工具调用后重置，不限制长任务累计接续次数。

- `/rollover global on`：持久开启。所有加载本扩展且共用同一配置目录的会话（包括子 Agent）都启用，不需要逐个执行命令。
- `/rollover global off`：关闭全局模式，按全局设置启用的会话恢复原有重试策略。
- `/rollover on`、`/rollover off`：仅在全局关闭时设置当前会话，重载、新建、恢复或 fork 后不保留局部开关。
- `/rollover`、`/rollover status` 或 `/rollover global status`：查看当前会话、全局开关和本会话计数。

输入 `/rollover ` 后按 Tab 补全参数。

页脚示例：`↻G 1/3 12/100`。`G` 为全局，`S` 为当前会话；两组数字依次是当前恢复的接续次数和当前标识的成功调用次数。关闭后隐藏。

`/rollover status` 分别显示**本次用户请求累计接续次数**、**当前恢复已接续次数**、**接续后连续被拒次数**和停止原因，即使 `notify: false` 也可查询。页脚的 `1/3` 表示自上次有效回复以来使用一次接续机会，不代表失败了一次。助手正常返回有效文本或工具调用后，当前恢复预算、连续被拒次数和停止原因清零；累计次数只作统计，不会阻止下一次恢复。因此，同一长任务可以多次成功接续，之后再遇到 250K 或 100 次调用上限仍能处理。HTTP 2xx、空回复、仅 thinking、摘要完成和扩展接续语均不算有效回复，不重置预算。

全局模式优先，生效时取代原有的局部开关。命令对当前会话立即生效；其他已运行的会话在下一轮模型请求开始前或查询状态时刷新，新会话在启动时读取。只共享配置，不共享计数和接续预算。

全局启用时，`client-mimic` 不再让子 Agent 和 fork 继承父会话的标识：每个 Pi 会话都拿到一套完全独立的 root 标识（session、thread、window、installation、claude session、device 全部重新生成，不带 `parent_thread_id`）。这样网关按 session id 统计额度时，子 Agent 不会计入主会话额度，子 Agent 轮换标识也不会连带改变主会话。只改标识，不改 profile 和会话配置；已继承过的会话在下次启动时自动脱离一次，关闭开关不会重新继承。详见 `../client-mimic/README.md` 的“Independent identities while session-rollover is enabled”。

`/rollover on` 是单会话开关。执行命令本身不会改写当前会话已保存的继承记录，也不影响其他会话的标识继承规则。

## 命中条件

**不限制 provider、端点和 HTTP 状态码。** 只要同时满足以下条件就会动作：

- 消息是助手的失败（`role: assistant`、`stopReason: error`）
- 错误文本里含一个完整的 JSON body，且它是 `invalid_request_error`（扁平 `{code, type, message}` 或标准嵌套 `{error: {type, message}}` 两种形状都支持）
- body 里的 `message` 同时包含明确的会话上限和新开会话指令，整句匹配。中文支持 `本/当前/该会话`、`已达/已达到/已超过`、`请新开会话/请开启新会话` 等不同写法；同时支持对应的英文文案（`This session has reached its limit of 100 API calls. Start a new session to continue. ...` 及 `rounds`/`turns`、`250K context` 等价表达）。允许空白、换行、中英文标点和末尾说明变化。例如：

```
当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）
本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）
当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）
This session has reached its limit of 100 API calls. Start a new session to continue. Previously approved records are unaffected.
This session has reached its limit of 100 API calls. Calls carry over across days and retries may count. Start a new session to continue. Previously approved records are unaffected.
This session is approaching the context limit of 250K. Start a new session to continue. Completed turns will still count toward your pass rate.
This session has reached its limit of 100 turns. Start a new session to continue. Completed turns are unaffected.
```

英文句子的尾注说明（例如「已完成轮次不受影响」「通过率仍会保留」等）允许变化，只要不含 `retry` / `try again` / `wait` / `稍后重试` 这类稍后重试分支，长度不超过 240 字符。

标准英文调用上限提示（仅空白差异）与中文标准调用上限提示一样按 `call-limit` 处理：达到本地 `callLimit` 或 `compactAtTokens` 时先压缩再接续，未达到时轮换标识后交给 Pi 原生重试一次。上面的 `Calls carry over across days and retries may count.` 是计数说明，不是稍后重试指令；允许它出现在调用上限与新会话指令之间，按 `call-limit` 处理。内部多余空白和换行也不再误归为 `manual-limit`。其他英文措辞变体与中文变体一样归为 `manual-limit`，轮换后直接压缩接续。

因为 Pi 对不同 API 的失败格式化方式不同（`<标签> API error (<状态>): <body>`、`<状态>: <body>`，或 SDK 已把 body 折进 message 的无前缀形式），前缀形状不做任何假设：跳过 `{retry}` 这类简单占位符后，只解析第一个候选对象，忽略后面追加的重试提示。外层 JSON 损坏时不会继续尝试解析内层对象。

仍会被拒绝的情况：其他数字或单位（如 `1000 轮`、`250M`、`1000 API calls`）、否定陈述、账号配额而非会话上限（如 `Your account has reached...`）、仅要求稍后重试或附带 `or retry later` 等备选分支、`code`/`type` 不是 `invalid_request_error`、嵌套 `error.code` 非空且不等于 `invalid_request_error`、数组包裹的 body、JSON 损坏、以及没有 JSON body 的纯文本。

数字和单位仍限定为 `100 轮`、`100 次` 或 `250K`（不区分 K 的大小写）。

### 密钥/凭据拦截（credential-block）

网关转发前的敏感信息拦截也会被识别（新旧中英文案，例如）：

```
This request was blocked before forwarding because it may contain a real API key, private key or other credential. Remove or redact it and try again, or start a new session.
检测到请求包含疑似真实密钥/私钥/凭据，已拦截未转发，请移除或脱敏后重试或新开会话
本会话已检测到疑似真实密钥或敏感违规内容，后续请求已自动中止；请清理后新开会话继续（账号未受影响）
```

普通鉴权/限流错误（如 `API key authentication is temporarily unavailable`、`Invalid API key provided`、缺少新开会话/脱敏指令的文案）**不会**被当成密钥拦截。

### 密钥拦截的处理（不走会话上限轮换）

密钥拦截是因为**请求内容**含有类密钥字面量，换 `session_id` 或压缩摘要都不能去掉触发内容（摘要请求本身也会被拦），所以 `credential-block` 单独走以下路径：

1. **不轮换 mimic 标识、不切换模型、不新建会话、不压缩摘要**，保留原会话 ID 和原始错误。
2. `kun-retry` 同样认领该错误，不追加 `[kun-retry-nl]` 或切换模型。
3. 开启本会话的出站上下文脱敏：每次 LLM 请求前的 `context` 钩子将消息（工具输出、用户/助手文本、工具调用参数）中的敏感字面量替换为 `【这是脱敏后的密钥片段】`。例如 `password: 123456`、`apiKey = "..."`、含字面量的 `Authorization: Bearer ...` 整段替换；独立 PEM 私钥块、JWT 和已知密钥前缀也会替换。结构化工具参数保留字段名与工具配对，只替换值。旧 `[REDACTED]`、`***`、`---` 等占位符仍兼容。
4. **只修改发送给模型的出站副本**，磁盘 JSONL 原始记录、UI 展示和内存会话原记录均保持不变，工具调用与返回配对不受影响。
5. 交回 Pi 原生重试（需要 `retry.enabled` 且 `maxRetries >= 1`）。未收到有效回复期间最多接续 `maxContinuations` 次，成功后重置；达到上限或原生重试不可用时停止，不把错误交回 `kun-retry` 无限重试。
6. 用户发送新的消息时自动关闭本轮脱敏开关并重置接续预算。模型收到脱敏上下文后应清理源文件/测试中的类密钥字面量（例如改成短占位符），避免下一轮真实工具输出再次带密钥。

扫描采用三类简单规则：**敏感字段名 + 字面量值**、**带字面量的认证头**、**已知密钥格式**。覆盖 `password/passwd/pwd/passphrase`、`secret/token/credential`、`apiKey/privateKey/accessKey/clientKey` 及常见大小写/下划线写法，并补充 Google、GitLab、npm、Hugging Face、Groq、Stripe 的常见密钥前缀。类型声明、环境变量引用、已有占位符和 `max_tokens/token_count` 等计数字段不处理。纯无引号、无数字的普通赋值可能是变量引用，因此不猜测它是否为密码；长字符串或高熵值本身也不足以判定密钥。

这是**报错后的上下文保护**，不是发送前全链路扫描：只在 rollover 开启且已发生凭据拦截后生效，不遍历仓库，不读取凭据文件，不改真正的 HTTP 鉴权头。系统提示、图片、编码后的秘密和独立摘要请求不在这套 `context` 钩子的覆盖保证内。

### 认证头代码合规拦截（auth-header-block）

以下明确要求排除认证头代码的错误与疑似密钥拦截分开识别，但**不是一命中就停止**：

```
This request includes authentication header code (such as Authorization: Bearer ...). For privacy and compliance, such code cannot be forwarded. Exclude the file or snippet, or start a new session. Your quota and pass rate are unaffected.
```

识别需同时包含认证头代码主题、明确禁止转发、排除/移除内容的指令；普通 `Invalid Authorization header`、`Missing authentication header` 不会匹配。

启用 rollover 时，按以下简单路径处理：

1. 检查最近一次 `context` 钩子可见的出站消息，确认能找到可排除的认证头代码；**不遍历仓库，也不猜测报错指向哪个文件**。
2. 将文本中包含认证头条目的整行（包括 `Authorization: Bearer ...`、占位符示例和变量引用）替换成 `【这是脱敏后的密钥片段】`；若跨行继续，则排除该文本块，避免只删除半个表达式。结构化工具参数中的 `Authorization` / `Proxy-Authorization` 字段从出站副本中删除。不是保留认证头代码、只遮住值；同时应用普通凭据脱敏。
3. 保留原始历史与错误，**不轮换标识、不切模型、不压缩**，交给 Pi 原生重试一次，消耗一次本轮接续预算。`kun-retry` 不追加 nl 提示，也不接手换模型，与插件加载顺序无关。
4. **找不到可排除的认证头代码、清理后的直接重试仍失败或为空/仅 thinking、接续预算用尽或原生重试不可用时才停止**，提示手动排除相关文件或片段。即使失败换成会话封停或上下文上限，也不会转去轮换或压缩。认证头拦截在同一次用户请求内最多自动接续一次，不反复尝试。

清理成功后，不再把后续普通上限的重试链误当成认证头清理失败；本轮出站内容清理仍保留，认证头拦截不会重复自动尝试。用户发送新的消息时，清理开关和当前恢复预算重置。未启用 rollover 或仅加载 `kun-retry` 时，没有负责内容清理的路径，因此保留原始错误并停止，不把原样请求交给 nl 模式无限重发。`/rollover status` 可查看停止原因，即使通知关闭也有效。

这里只处理钩子可见的消息内容，不修改系统提示、真实 HTTP 鉴权头或源文件，也不保证覆盖编码内容和任意形式的认证代码；需要按网关要求同步清理触发源。

### 远端会话被封停（session-stopped）

网关在对同一会话连续多次拦截或检测到敏感内容后，可能直接停止该远端会话并要求新开。以下两类（以及中英文对应变体）都归为 `session-stopped`：

```
This session was stopped because it may contain a key, token or sign-in credential. Remove that material and start a new session. Your account is unaffected.
This session was stopped because it may contain confidential or restricted sensitive information. A failed session may affect your pass rate and concurrency tier. Remove that material and start a new session.
```

这类封停针对的是远端会话本身，**不能留在原会话里重试**。处理方式：

这类封停既可能是密钥字面量引起，也可能是普通敏感资料引起（例如二进制提取字符串、地址映射表、受限文档），而密钥正则脱敏对后者完全无效（实测 `redactions: 0`）。因此**绝不在同一远端会话上原样重发**，处理方式是“换标识 + 逐级排除近期工具输出原文 + 出站提示勿原样重读 + 原生重试”：

1. **先轮换远端会话标识**（拿全新远端会话，不在已死的 `session_id` 上重试），不压缩上下文、保留原错误。
2. 在出站上下文副本中**按恢复次数递进排除工具输出原文**，并保留 `toolCallId` 配对，把内容替换为占位提示（大意：该输出因触发网关敏感资料限制已省略，请勿原样重新读取/cat 相同原文，改用统计、文件名或概括结果的命令，或先做其他工作）：
   - **第 1 次**：排除最近一批连续的工具输出（并发工具调用同一批整批排除）；已排除的条目在本次用户请求内保持排除。
   - **第 2 次**：排除最近 4 批工具输出（连同第 1 次已排除的继续排除）。
   - **第 3 次起**：排除本轮用户输入之后的全部工具输出。
3. 同时开启出站凭据脱敏（`【这是脱敏后的密钥片段】`）与认证头清理状态保护；只改出站副本，**磁盘 JSONL 与内存历史中的原始工具输出完全不动**。
4. 请求 Pi 原生重试，消耗当前恢复的 1 次额度（默认最多 `maxContinuations = 3` 次）。成功后返回有效文本或工具调用会重置恢复预算与连续被拒状态；连续 3 次都没有有效回复、原生重试不可用或身份轮换失败时才停止。
5. **`kun-retry` 配合**：只要 `session-rollover` 开启，无论谁前谁后加载或 `nl: true`，`kun-retry` 都不追加 nl 提示、不切模型。**即使未开启 `session-rollover`**，`kun-retry` 遇到 `session-stopped` 也不会在已被网关封停的同一个远端会话上用 nl 无限重试，而是保留原始错误并停止。

用户发送新的非扩展消息时，已排除列表和恢复预算一起清空，恢复正常上下文。

## 匹配后的处理

识别到上限后，`kun-retry` 不再追加 nl 重试提示，也不切换模型。插件先检查接续预算和压缩条件；如果需要原生重试，还会先检查 Pi 的重试设置。

压缩判断：

- **上下文上限、100 轮上限、仅正则匹配的变体**：网关已明确判定当前会话不可继续，直接压缩。
- **100 次调用上限**：当前标识下成功调用数达到 `callLimit`，或本地估算上下文达到 `compactAtTokens` 时压缩；否则只换标识，交给 Pi 原生重试一次。

## 动作顺序

1. **先轮换远端会话标识**。通过 `client-mimic` 发布的共享服务换取一套全新的、彼此独立的 root 标识：session、thread、window、claude session、device、installation 全部重新生成，不继承父会话；profile 和会话配置保持不变。轮换在压缩之前完成，所以压缩请求本身也用新标识，不会和已经过长的旧远端会话并在一起。
2. **需要压缩**：`ctx.compact()` 先终止当前运行，再做一次真实的摘要压缩，完成后发送一条接续语继续任务。压缩被取消或摘要请求失败则停止，不接续。Pi 判定没有可压缩的历史（会话过短或刚压缩过）时不压缩，直接发送接续语。
3. **不需要压缩**：保留网关原始错误并追加重试提示，请求 Pi 原生重试。是否执行取决于 Pi 剩余的重试预算。

## 终止条件

- 压缩后发出接续语（包括没有历史可压缩时直接发送）却未收到有效回复，又命中同类上限，例如再次收到 `100 turns`，则保留原始错误并停止，不再重复压缩。此时即使页脚只显示 `1/3`，也不会把错误交给 `kun-retry` 继续重试。
- **未收到有效回复期间**最多接续 `maxContinuations` 次（默认 3）。用完后再命中目标错误才停止；正常返回有效文本或工具调用后重置恢复预算。累计成功接续三次不是停止条件。新用户输入同时重置恢复预算、累计统计、连续被拒次数和停止原因。
- `client-mimic` 服务缺失、版本过旧、profile 未激活、会话实例不匹配或轮换失败时停止。即使 Pi 会话 ID 相同，也不操作其他 `sessionManager` 实例的标识。
- 需要原生重试但重试关闭、次数为零或设置读取失败时停止。以上停止分支保留原始错误，阻止 Pi 因 429 等状态再次请求，不影响下一条用户消息。
- 压缩被取消或摘要请求失败时停止。Pi 判定没有可压缩的历史时不停止。
- 用户主动取消时不动作。
- 关闭生效、重载、切换会话或收到新的非扩展输入后，旧压缩回调不会再发送接续语。全局已开启时，新实例仍按全局设置启动。

## 配置

配置文件 `~/.pi/agent/session-rollover.config.json`（支持 `PI_CODING_AGENT_DIR`）。启动和查询不创建文件；只有 `global on/off` 会写入 `globalEnabled`，保留其他字段。缺失或损坏时按默认值运行，写入时拒绝覆盖损坏的配置。

```json
{
  "globalEnabled": false,
  "callLimit": 100,
  "compactAtTokens": 240000,
  "maxContinuations": 3,
  "continuePrompt": "提示：此前本会话的全部消息与上下文均完整保留。请从中断处继续当前任务，不要重复已经完成的步骤，也不要重新开头。",
  "notify": true
}
```

## 与其他插件的关系

- 部署时保留 `session-rollover/` 下的 `index.ts`（事件与命令）、`config.ts`（配置读写）、`service.ts`（可选服务适配），以及 `../shared/session-limit.ts`（与 `kun-retry` 共用的识别规则）。
- 不新开 Pi 会话，不安装请求中间件，不接管压缩实现，不修改 `client-mimic` 的 profile。
- 需要 `client-mimic` 提供会话标识轮换；版本过旧、不支持轮换时会明确报错并停止。
- 全局启用时会让 `client-mimic` 放弃父会话标识继承（见上）。
- 需要同时重载新版 `kun-retry`（若使用）。开关通过 Pi 事件总线按 sessionManager 对象同步，两边用同一份识别规则，不依赖加载顺序。
- 未启用时，会话上限与普通凭据拦截沿用原有策略，包括 `kun-retry` 的 nl 模式；明确要求排除认证头代码或**已被网关封停会话**的错误例外，因为前者禁止原样重发、后者的远端会话已失效，`kun-retry` 保留原错并停止，不再对死会话 nl 无限重发。

## 测试

```
npm install
npm run check
npm test
```

`test/logic.test.mjs` 覆盖识别规则与决策分支。`test/sdk.test.mjs` 使用真实 Pi SDK、临时配置和模拟 provider，验证插件加载顺序、轮换、压缩、接续、终止条件和会话隔离；它依赖完整仓库下的同级插件，并禁用外部网络。
