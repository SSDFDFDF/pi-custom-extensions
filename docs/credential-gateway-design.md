# 本地密钥与登录凭据脱敏网关设计

**状态：仅设计，尚未实现。** 不新增可运行扩展、依赖或默认配置，不改变现有会话历史和工具行为。

建议采用**独立本地脱敏核心 + 多种接入适配器**。Pi 扩展只是接入端，其他 CLI、IDE、
MCP 宿主、日志与导出工具可以复用同一套规则。先建立可复用的处理接口，再按需要增加出站代理。

## 1. 仓库现状与目标

当前 `shared/session-limit.ts` / `session-rollover` 已能识别远端凭据拦截，随后在本轮重试中
脱敏出站上下文。这属于**错误恢复**，不是预防：首次请求已离开本机，新输入还会关闭本轮
脱敏；原有 `context` 规则也不能覆盖系统提示词、摘要生成等所有路径。

应保留 rollover 的恢复职责，另行设计发送前处理能力：

```text
Pi / IDE / CLI / MCP 宿主 / 日志或导出工具
                  │
          adapter：选取待处理的数据
                  │
       本地凭据网关（不访问外网）
          检测 → 策略 → 单向替换
                  │
          安全结果 + 无原文统计
                  │
       客户端继续调用模型或写入日志
```

处理服务本身不等于网络安全边界。有严格防泄漏要求时，需要本地出站代理在全部改写完成后
检查实际请求正文，并结合 OS/容器出站限制，防止客户端绕过代理。

## 2. 类似实现与取舍

以下参考来自公开 README / 源码的查阅，不代表安装并实测这些项目。

| 参考实现 | 可以借鉴 | 本方案的取舍 |
|---|---|---|
| [Pi `pi-jev-redact`](https://github.com/BubbatheVTOG/pi-redact) | 最终 `before_provider_request` 处理、显式规则、可信项目配置 | 不能只靠输入钩子；最终扩展钩子仍可被后续改写或独立请求绕过 |
| [Pi `pi-pii-redact`](https://github.com/chrisdoc/pi-pii-redact) | 本地检测、占位符、工具接入 | 首期聚焦凭据，不引入 NER；不自动还原模型返回的占位符 |
| [Gitleaks](https://github.com/gitleaks/gitleaks/blob/master/README.md) | 规则 ID、密钥捕获组、关键词预筛、按规则 allowlist | 可作为规则来源或检测插件，不在每次请求上扫描整个 Git 仓库 |
| [Yelp detect-secrets](https://github.com/Yelp/detect-secrets/blob/master/README.md) | 插件、过滤器、误报审计 | 高熵不能单独作为硬拦截依据；登录密码需要字段和上下文检测 |
| [Microsoft Presidio](https://github.com/microsoft/presidio/blob/main/docs/anonymizer/index.md) | 检测与匿名化分离、区间与重叠处理 | 借鉴架构，不默认引入完整 Python/NLP 服务 |
| [LLM Guard Secrets 源码](https://github.com/protectai/llm-guard/blob/main/llm_guard/input_scanners/secrets.py) | 面向 prompt 的 secrets scanner | 所查版本使用临时文件且提供部分遮挡/MD5 替换；本方案不落原文，默认完整替换 |

## 3. 核心架构

### 3.1 分层

1. **Detector**：找候选，不替换。返回 `ruleId / category / path / range / confidence`，
   不返回密钥值。文本范围统一约定为 UTF-16 code units。
2. **Policy**：决定 `redact / block / review`，控制误报、允许范围和不可检查的数据。
3. **Transformer**：候选区间归并后一次替换，保留 JSON 结构与工具配对关系。
4. **Adapter**：负责数据投影和接入；Pi、stdio、UDS、MCP、模型协议代理复用核心规则。

默认只处理调用方选定的数据区域，不盲扫整个 provider envelope。
协议字段里的 `token` 和登录数据里的 `token` 不能按同一种语义处理。

### 3.2 检测优先级

- 完整或截断 PEM 私钥、已知密钥前缀、JWT 等高置信格式。
- JSON / env / YAML / CLI 中的 `password / secret / token / private_key / ...` 字段，
  `Authorization / Cookie / Set-Cookie` 文本、URL userinfo、敏感 query 参数。
- 用户**显式选择**的本地环境变量名或凭据来源，形成 exact-value 检测规则；值只留在内存。
  不自动遍历全部环境变量、`auth.json`、浏览器存储、SSH 目录或系统钥匙串。
- 企业自定义密钥、PII、编码检测可以后续接入，但须独立说明覆盖范围和成本。

保留 `process.env.PASSWORD` / `${DB_PASSWORD}` 等引用，不解析成真实值。
检测到疑似凭据不代表凭据真实有效，禁止为了确认而访问服务尝试登录。

### 3.3 替换与错误策略

- 默认完整替换为 `[REDACTED]`，不保留首尾字符，不提供原文查询或还原接口。
- 多个密钥需要区分时，可考虑请求域内随机标号；避免确定性 hash 暴露弱密码关联。
- JSON 属性名本身若包含密钥，优先拒绝，避免重命名碰撞或改变工具语义。
- 按数据格式确定值边界：env 的逗号/花括号可能属于密码，URL query 的 `&` 是分隔符，
  JSON 和 CLI 又有不同的引号/转义规则；不能只靠同一条赋值正则。
- 错误或阻断时不返回原数据，不允许客户端自动降级为直连。不可检查的内容在严格模式下拒绝。
- 不向模型暴露 `resolve_secret`。确需本地鉴权时，另设受控执行器，限定目的地、动作和工具
  参数，由本地用户批准；执行器与脱敏服务分权。

### 3.4 配置、安全与审计

- 用户级策略为准；项目策略只能增强保护。放行需本地用户显式批准，绑定规则、路径、时间范围，
  不能靠待检查文本中的注释或指令关闭检测。
- 自定义正则检查复杂度，优先 RE2 类引擎；设置输入大小、深度、节点数、超时和并发上限。
- 不记录请求正文、密钥片段、完整出错样本；仅记规则计数、动作、耗时和 coverage。
  错误对象和 JSON path 也可能包含原文，需避免直接输出。
- 请求之间不保存密钥映射。JS GC 不提供可靠内存清零保证，不能承诺抵御内存读取攻击。
- 共享 daemon 优先 UDS + 私有目录 `0700` / socket `0600` + 同 UID 校验。
  如必须 HTTP，则绑定 loopback、认证、拒绝浏览器 Origin、关闭 CORS 与正文日志；
  `127.0.0.1` 本身不是访问控制。

## 4. 接口草案

进程内可以提供文本和选定 JSON 数据的处理接口；跨语言优先 stdio，避免为初期接入打开端口。
以下仅为待验证的协议示例，字段和限制尚未定稿。

请求（使用合成数据）：

```json
{"v":1,"source":"cli","profile":"credentials","data":{"login":{"user":"Ada","password":"demo"}}}
```

响应：

```json
{"v":1,"ok":true,"status":"redacted","data":{"login":{"user":"Ada","password":"[REDACTED]"}},"redactions":1,"coverage":"text-only"}
```

- `source` 只描述场景，不能授权降级、放行或还原；`profile` 必须属于本地策略允许的集合。
- 状态区分 `clean / redacted / blocked`；阻断及错误响应省略 `data`。
- 初期 stdio 可每进程处理一个 UTF-8 JSON 文档，限制为 1 MiB；通过 stdin 传入，不把凭据
  放入 argv、URL 或 shell history。客户端核对版本、状态和退出码，设置超时。
- 后续分类 findings 仅提供规则、位置和置信信息，不返回匹配原文。
- stdio 只处理数据，不转发模型请求；转发代理是独立的接入方式。

## 5. Pi 接入方案与保证边界

未来扩展应显式加载，默认不启用。Pi 1.9.x 的候选接入点：

- `context_with_system`：处理会话文本、系统提示词/sections、工具参数、bash 输出和摘要的
  出站副本，不改真实工具执行或本地 session。
- `before_provider_request`：再次检查常见模型协议的已知正文路径，包括 provider instructions
  和序列化工具参数；加载顺序需在其他 body 改写扩展之后验证。
- 保留 tool ID / call ID / tool name / schema / metadata / cache key / response ID，
  不改真正的 HTTP 鉴权头；文本中的认证头属于待处理内容。
- Pi 会捕获处理器异常并保留此前数据，因此失败路径不能只抛异常；应请求中止并返回安全
  替代数据，同时验证最终网络层确实没有发送原文。

不能仅凭这两个钩子宣称全链路 fail-closed：

1. 后续扩展可能重新注入原文，独立发出的请求也可能完全绕过钩子。
2. 内建压缩、`compact-model`、分支摘要、子代理或直连 `complete/streamSimple` 需逐项接入。
   处理已有摘要消息，不等于保护了摘要生成请求。
3. 图片/OCR、二进制附件、编码或拆分秘密、未知 provider 字段需要专门处理或严格拒绝。
4. 签名 thinking/reasoning、schema、metadata、媒体字段若不可安全检查，不能破坏签名或
   声称已检查；严格场景必须定义拒绝策略。
5. 原始文件、会话 JSONL、工具日志、截断输出文件仍可能保存凭据。磁盘脱敏需在持久化入口
   单独设计，不能悄悄改写已有历史。
6. 同 UID 恶意进程、被入侵宿主、客户端主动绕过，以及启发式漏报/误报不由普通扩展解决。

## 6. 实施顺序与验收计划

**本次只提交方案，以下均为后续工作，不表示已交付或已通过验证。**

1. 核心：区间检测器、规则分类、exact-value 注册、可信策略、误报数据集和性能预算。
2. 接入：进程内 API、stdio、Pi 显式加载扩展，再补齐压缩、分支摘要、子代理、MCP、日志和导出。
3. 严格网关：UDS daemon 和必要的模型协议代理；目的地 allowlist，拒绝任意转发 URL 和跨域
   重定向，扫描完成前不发送正文；固定阻断错误不进入无限重试。分别验证 HTTP/WebSocket/SSE。
4. 可选受控凭据执行器：只有确有需求时才设计，与脱敏服务分权，不允许模型自由还原。

验收应覆盖：原文输入不修改、幂等、私钥、短密码、中文字段、URL、Cookie、JSON 转义、
env 值的逗号/花括号、CLI 未闭合引号、JSON 属性名、占位符前后缀、工具配对、鉴权路径保留、
错误不回显、资源限制，以及真实发送前检查与不可检查输入的拒绝行为。

建议先确认处理范围和威胁模型，再实施薄接入核心；不要一开始接管全部本地凭据或重写所有模型协议。
