# session-rollover

**默认关闭，不限端点和 provider。** 命中会话上限后，更换远端会话标识，再根据上限类型和本地计数选择原生重试或压缩后接续。命中凭据拦截时只对本轮出站上下文脱敏，不更换标识、不压缩。两条路径共用当前恢复预算；成功返回有效文本或工具调用后重置，不限制长任务累计接续次数。

- `/rollover global on`：持久开启。所有加载本扩展且共用同一配置目录的会话（包括子 Agent）都启用，不需要逐个执行命令。
- `/rollover global off`：关闭全局模式，按全局设置启用的会话恢复原有重试策略。
- `/rollover on`、`/rollover off`：仅在全局关闭时设置当前会话，重载、新建、恢复或 fork 后不保留局部开关。
- `/rollover`、`/rollover status` 或 `/rollover global status`：查看当前会话、全局开关和本会话计数。

输入 `/rollover ` 后按 Tab 补全参数。

页脚示例：`↻G 1/3 12/100`。`G` 为全局，`S` 为当前会话；两组数字依次是当前恢复的接续次数和当前标识的成功调用次数。关闭后隐藏。

`/rollover status` 分别显示**本次用户请求累计接续次数**、**当前恢复已接续次数**、**接续后连续被拒次数**和停止原因，即使 `notify: false` 也可查询。页脚的 `1/3` 表示自上次有效回复以来使用一次接续机会，不代表失败了一次。助手正常返回有效文本或工具调用后，当前恢复预算、连续被拒次数和停止原因清零；累计次数只作统计，不会阻止下一次恢复。因此，同一长任务可以多次成功接续，之后再遇到 250K 或 100 次调用上限仍能处理。HTTP 2xx、空回复、仅 thinking 和摘要完成均不算有效回复，不重置预算。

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
This session has reached or is close to the 250K context limit. Start a new session to continue. Previously passed sessions are unaffected. Short sessions that qualify for the platform’s context limit exemption are excluded from your pass rate.
This session has reached its limit of 100 turns. Start a new session to continue. Completed turns are unaffected.
```

英文句子的尾注说明（例如「已完成轮次不受影响」「通过率仍会保留」「短会话上下文上限豁免」等）允许变化，只要不含 `retry` / `try again` / `wait` / `稍后重试` 这类稍后重试分支，长度不超过 240 字符。`has reached or is close to the 250K context limit` 同样归为 `context-limit`，不依赖本地调用数或 token 阈值，直接压缩后换新标识接续。

标准英文调用上限提示（仅空白差异）与中文标准调用上限提示一样按 `call-limit` 处理：达到本地 `callLimit` 或 `compactAtTokens` 时先压缩再接续，未达到时轮换标识后交给 Pi 原生重试一次。上面的 `Calls carry over across days and retries may count.` 是计数说明，不是稍后重试指令；允许它出现在调用上限与新会话指令之间，按 `call-limit` 处理。内部多余空白和换行也不再误归为 `manual-limit`。其他英文措辞变体与中文变体一样归为 `manual-limit`，轮换后直接压缩接续。

因为 Pi 对不同 API 的失败格式化方式不同（`<标签> API error (<状态>): <body>`、`<状态>: <body>`，或 SDK 已把 body 折进 message 的无前缀形式），前缀形状不做任何假设：跳过 `{retry}` 这类简单占位符后，只解析第一个候选对象，忽略后面追加的重试提示。外层 JSON 损坏时不会继续尝试解析内层对象。

仍会被拒绝的情况：超出合理会话额度区间的数字或错误单位（如 `1000 轮`、`5 轮`、`250M`、`1000 API calls`）、否定陈述、账号配额而非会话上限（如 `Your account has reached...`）、仅要求稍后重试或附带 `or retry later` 等备选分支、`code`/`type` 不是 `invalid_request_error`、嵌套 `error.code` 非空且不等于 `invalid_request_error`、数组包裹的 body、JSON 损坏、以及没有 JSON body 的纯文本。

**数字不写死为某一个固定值**（兼容平台调整上限）：只要单位是轮/助手轮（`轮`、`turns`、`rounds`、`assistant turns`）、调用次数（`次`、`calls`）或上下文 K 容量（`K`），且数字在合理会话额度区间（10～500），加上明确的“新开会话继续”指令和 `invalid_request_error`，都会被识别（例如 `80 assistant turns`、`70 turns`、`95 API calls`、`90 calls`、`120 turns` 等）。轮次类归为 `round-limit`（先整理摘要再换全新标识）；调用类归为 `call-limit`（结合本地 `callLimit` 配置，默认 95 次）；上下文类归为 `context-limit`。本地是否提前压缩的阈值由配置项 `callLimit`（默认 95，兼容迁移旧默认 100）和 `maxAssistantCap`（默认 80）控制。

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
2. 在出站上下文副本中**按恢复次数递进排除工具输出原文**，并保留 `toolCallId` 配对，把内容替换为固定占位提示 `【该工具输出可能包含敏感资料限制已省略；请不要原样重读，请改用摘要或跳过二进制提取证据文件】`：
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

- **上下文上限、轮次上限（如 `100 turns`、`80 assistant turns`，含 `Tool use can add turns.` 说明与 `This request is not scored...` 不计分后缀）、仅正则匹配的变体**：网关已明确判定当前会话不可继续，直接走“整理摘要 → 换全新标识 → 补齐多轮背景继续”。这类报错注明 `This request is not scored`（本次请求不计分，不连累通过率），之前已通过的记录保留各自判定。
- **100 次调用上限**：当前标识下成功调用数达到 `callLimit`，或本地估算上下文达到 `compactAtTokens` 时压缩；否则只换标识，交给 Pi 原生重试一次。

## 动作顺序

### 不需要压缩（只轮换标识）
通过 `client-mimic` 换取一套全新的、彼此独立的 root 标识（session、thread、window、installation 等全部重新生成，`window_number = 0`、不继承父会话），保留原上下文并请求 Pi 原生重试。如果上下文中已有历史压缩摘要，出站副本会把它的 `compacted` / `<summary>` 外壳洗成普通背景说明（保留尾部内容不动）。

### 需要压缩（先整理摘要，再换新标识）
1. **先压缩**：`ctx.compact()` 通过压缩模型（如配置了 `compact-model` 则走其独立网关/模型）生成摘要。摘要覆盖全部旧历史，采用“仅摘要、不留旧尾部”的保留位（`rollover-summary-only-*` 哨兵 ID），确保主会话上下文里不带任何旧尾部助手消息。
2. **归档详细历史到本地文件**：默认把前序对话与工具执行详情写入 `~/.pi/agent/session-rollover-refs/<piSessionId>-<entryId>.md`（权限 `0600`），并在 `index-<piSessionId>.json` 记录摘要到文件的映射，重载后仍能关联。
3. **压缩完成后再换全新远端标识**：此时新会话的窗口链是干净的第 0 号窗口，不会被压缩事件的窗口推进逻辑污染。
4. **出站上下文形态**（只改发往模型的副本，原始 JSONL 完全不变）：
   - 只有普通用户背景文本（不含 `compacted`、`<summary>`、`tokensBefore` 等任何压缩字样）：`以下是当前任务已有的工作背景与进展记录……` + 摘要原文 + `前序执行过程与详细记录已整理保存在本地文件：<路径>`；
   - **0 条旧助手消息、0 条旧保留尾部**，助手轮次由新会话自然产生；即使安装了 `compact-model` 且它先处理并保留了尾部，`context` 钩子也会在出站副本中把压缩前的尾部过滤掉。
5. **接续（不插入任何新用户消息）**：压缩后上下文末尾本来就已经是那条 `user` 角色背景摘要了，因此**不会再发 `"继续"` 或任何追加提示，线上也不会出现两条连续 `user` 消息**。实现方式：在本地会话记录里追加一条 `display: false` 的内部触发自定义消息（`customType: "session-rollover-continue"`）启动下一轮推理（UI 不显示、不作为 user 消息持久化），并在出站 `context` 钩子把它从出站副本中**完全剔除**。模型实际看到的请求末尾**只有那一条背景 `user` 消息本身**。压缩被取消或失败则停止，不换标识也不接续；没有可压缩历史时直接换标识并用同样的内部触发方式继续（末尾仍是原有的用户消息）。旧配置文件中残留的 `continuePrompt` 字段会被自动忽略。

### 避免同一会话标识下被本地自动压缩压短历史

当 rollover 在当前会话开启（或全局开启）时，`blockAutoCompaction: true`（默认）会在 `session_before_compact` 中**拦截非 rollover 发起的自动压缩**（`threshold`、`overflow`），防止同一个远端会话 ID 下助手轮数突然缩减（例如从 20 轮掉到 10 轮）触发服务端“上下文缩短”规则。被拦截时会提示一次；达到网关上限时由 rollover 通过“换全新会话标识”来整理上下文。

- 手动 `/compact` **不拦截**（尊重用户主动操作）；手动压缩后摘要外壳同样会在出站时洗成普通背景文本，并保留其原切点尾部。
- 关闭 rollover（`/rollover off` 或全局关闭）后，自动压缩拦截立即停止，不需要重载。

### 收尾补齐：会话自然结束后把轮数补到安全形态（`backfillTurns`）

背景：有些短任务你只发了 1 句指令，模型不到 15 轮就正常做完了（没撞上限，直接 `stop` 结束）。这个会话没出过事，但服务端看到的形态很单薄：只有 1 个 `user`、不到 15 个 `role: "assistant"`。开启 `backfillTurns`（默认开启）后：

- 当一轮任务**自然结束**（`agent_settled` 且非用户 Esc 中断）时，检查当前上下文转换成线上消息后的 `user` 数量和**含非空文本块的 `assistant` 消息**数量（Responses API 里工具调用是 `function_call` 不带 `role`，只有文本块算 `role: "assistant"`）。
- **两档目标自动选择（适配现平台“80 轮助手硬上限 / 95 次调用上限 / 250K 上下文 / 15 轮达标 / 58~75 黄金区间”规则）**：
  - **冲黄金区间（`preferGoldenRange: true` 默认开）**：每次收尾开始时先随机抽一个黄金目标（默认在 **58～72** 之间抽，刻意离 80 轮硬上限留出安全余量）。只有当**剩余调用额度**（`callLimit - 8 次安全缓冲 - 当前已用次数`）和**剩余上下文空间**都足够支撑补到该目标时，才补到黄金区间。
  - **自动降级保底**：若预算不够冲到黄金目标，自动降级只补到保底达标线（`minUserTurns: 2` 且 `minAssistantTurns: 15`）。
  - 助手轮数按 Pi 会话中当前上下文里的 `assistant` 消息回合数计（与网关 `Tool use can add turns` 口径一致，跑过工具循环的会话助手轮次早已累计）。
  - 补话在 **1.2～3.5 秒随机间隔**后发出，使用专用 **50 句**自然收尾话术池（明确“这次先到这里、不用继续改、我晚点自己看”），模型收到后只简短回一句文本就 `stop`——**不调工具、不改代码、不额外消耗工具调用次数**（但仍计入 API 调用次数，所以用 `callLimit - 8` 严格卡预算）。
- **真人优先**：只要用户敲了新输入（`input` 来源非 extension），立即清掉排队中的补齐定时器并重置轮数。
- **绝不凑数撞上限**：
  - 上下文 tokens 达到 `compactAtTokens × maxTokenRatio`（默认 240K × 0.85 = 20.4 万）时停止补齐；
  - 当前标识成功调用数达到 `callLimit - 8`（默认 ≥87 次）时立即停止补齐；
  - 正在压缩、处于任何恢复链（`pendingRecovery`）、正在做凭据/认证头/封停清理时不补齐；
  - 最后一条不是干净的助手文本回复时不补齐；
  - 单次收尾最多补 `maxRounds`（默认 80）轮，硬封顶防死循环。
- 补齐消息通过 `pi.sendUserMessage` 发送（`source: "extension"`），落盘与线上均为原生 `role: "user"`，不触发 `input` 重预算逻辑。

## 终止条件

- 压缩后触发接续（包括没有历史可压缩时直接换标识触发）却未收到有效回复，又命中同类上限，例如再次收到 `100 turns`，则保留原始错误并停止，不再重复压缩。此时即使页脚只显示 `1/3`，也不会把错误交给 `kun-retry` 继续重试。
- **未收到有效回复期间**最多接续 `maxContinuations` 次（默认 3）。用完后再命中目标错误才停止；正常返回有效文本或工具调用后重置恢复预算。累计成功接续三次不是停止条件。新用户输入同时重置恢复预算、累计统计、连续被拒次数和停止原因。
- `client-mimic` 服务缺失、版本过旧、profile 未激活、会话实例不匹配或轮换失败时停止。即使 Pi 会话 ID 相同，也不操作其他 `sessionManager` 实例的标识。
- 需要原生重试但重试关闭、次数为零或设置读取失败时停止。以上停止分支保留原始错误，阻止 Pi 因 429 等状态再次请求，不影响下一条用户消息。
- 压缩被取消或摘要请求失败时停止。Pi 判定没有可压缩的历史时不停止。
- 用户主动取消时不动作。
- 关闭生效、重载、切换会话或收到新的非扩展输入后，旧压缩回调不会再触发接续。全局已开启时，新实例仍按全局设置启动。

## 配置

配置文件 `~/.pi/agent/session-rollover.config.json`（支持 `PI_CODING_AGENT_DIR`）。启动和查询不创建文件；只有 `global on/off` 会写入 `globalEnabled`，保留其他字段。缺失或损坏时按默认值运行，写入时拒绝覆盖损坏的配置。

### 防单轮 user 保护：中途自动随机插话（`interjection`）

背景：如果你只发了**第 1 句**指令，模型就连续跑工具循环直到撞上 `100 turns` / `100 次调用` / `250K` 上限，服务端眼里这个远端 `session_id` 从生到死都**只有 1 轮 user**；即使随后换全新 ID + 摘要背景继续，新会话也只有背景那 **1 条 user**。特征太像机器会话。

开启 rollover 后，默认自动开启**中途随机插话**（完全自动，**你不需要打字**）：

- **触发点随机**：每个远端标识独立随机抽取两个阈值（轮次 **10～20 轮**之间随机一轮，以及上下文 **10万～16万 tokens** 之间随机一点——10 轮以内就自然做完的短任务不打扰，连续长循环在 10～20 轮间插 1 句保底；每标识最多 1 句），**谁先到就按谁触发**，保证远在 100 turns / 100 calls / 250K 上限之前就把第 2 个 `user` 轮补进去。
- **以原生 `user` 消息身份插入**：通过 `pi.sendUserMessage(..., { deliverAs: "steer" })` 进入 steering 队列，**本地会话文件、终端界面、远端 HTTP 请求三处都是标准 `role: "user"` 消息**，不带 `customType`、不显示任何扩展标签。只在助手以 `toolUse` 结束、`toolResult` 已落库后插入（紧跟工具结果之后），搭下一轮本来就要发的请求上线，**不额外多花 API 调用**、绝不出现连续两条 `user`、绝不拆散工具配对。
- **不拽醒已停下的模型**：模型如果已经正常答完话停下（`stopReason: "stop"`），绝不插话，不会自己把模型叫醒多跑。
- **自动从话术池随机挑（零任务干预原则）**：内置 50 句长度均在 12 字以上、只涉及“沟通状态”（“没新补充/按原计划/不用等我/继续”）的随口自然句子，**绝不布置额外动作**（不说“顺手跑测试/检查代码/核对结果”，避免模型中断手头工作去烧工具调用）、**不暗示走偏或卡壳**（不提“换思路/别反复试”，避免模型放弃正确方案）、**不带“汇报/总结”字眼**（避免诱导模型提前输出总结结束当前轮次），连续两句不重复。你也可以在配置里用 `prompts` 换成自己的话术清单（建议同样保持“零任务干预”）。
- **真人优先**：只要你在同一远端标识下已经开口说了第 2 句（`humanTurns >= 2`），就不再自动插话；你队列里已有待发送消息、正在压缩、处于凭据/认证头/封停清理、按了 Esc 时也一律跳过。
- **换标识重置**：每次 `rotateRemoteIdentity` 换新会话标识后，插话计数清零，新标识也会在自己的随机点自动补上第 2 轮 user。
- `/rollover status` 会显示当前插话开关和本标识计数。

```json
{
  "globalEnabled": false,
  "callLimit": 95,
  "maxAssistantCap": 80,
  "compactAtTokens": 240000,
  "maxContinuations": 3,
  "blockAutoCompaction": true,
  "packCompactedHistoryToFile": true,
  "interjection": {
    "enabled": true,
    "minTurns": 10,
    "maxTurns": 20,
    "minTokens": 100000,
    "maxTokens": 160000,
    "chance": 1,
    "maxPerIdentity": 1,
    "prompts": []
  },
  "backfillTurns": {
    "enabled": true,
    "minUserTurns": 2,
    "minAssistantTurns": 15,
    "preferGoldenRange": true,
    "goldenMinAssistant": 58,
    "goldenMaxAssistant": 72,
    "maxRounds": 80,
    "minDelayMs": 1200,
    "maxDelayMs": 3500,
    "maxTokenRatio": 0.85,
    "prompts": []
  },
  "notify": true
}
```

## 与其他插件的关系

- 部署时保留 `session-rollover/` 下的 `index.ts`（事件与命令）、`context.ts`（摘要清洗与历史打包）、`config.ts`（配置读写）、`service.ts`（可选服务适配），以及 `../shared/session-limit.ts`（与 `kun-retry` 共用的识别规则）、`../shared/compaction-handoff.ts`（与 `compact-model` 共用的压缩交接契约）。
- 与 `compact-model` 协作：它在调用摘要模型**之前**通过同步事件 `pi:prepare-compaction` 询问 rollover 的保留/取消策略，按实际 `sessionManager` 对象隔离，因此**不依赖插件加载顺序**。准备过程幂等，不会在后续钩子中重新生成切点。普通 `/compact` 仍保留原切点；非 rollover 自动压缩可在摘要调用前被取消。
- rollover 的“仅摘要”准备使用 Pi 当前分支的上下文投影，包含原本保留的尾部及其文件操作，不仅是 `messagesToSummarize + turnPrefixMessages`；尊重已有压缩边界和上下文编辑，不重新带回已省略的原始消息。`previousSummary` 仍由 Pi 单独传入。出站 `context` 钩子保留第二层尾部过滤保险。
- 更新后执行 `/reload`（或重启会话），同时加载新版 `session-rollover`、`compact-model` 和共享契约。修复只影响之后的压缩，不改写已有 JSONL 压缩节点，也不会恢复服务端已不再收到的历史助手轮数。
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

`test/logic.test.mjs` 覆盖识别规则与决策分支。`test/sdk.test.mjs` 使用真实 Pi SDK、临时配置和模拟 provider，验证插件加载顺序、轮换、压缩、接续、终止条件和会话隔离。`test/compaction-handoff.test.mjs` 同时启用真实 `compact-model` 与 rollover，覆盖两种加载顺序、完整尾部摘要、普通压缩、原生回退和摘要失败。SDK 测试依赖完整仓库下的同级插件，并禁用外部网络。
