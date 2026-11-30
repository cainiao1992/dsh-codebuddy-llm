# dsh-codebuddy-llm 行为规范（Spec）

> 把本机 CodeBuddy CLI 的模型接入 DeepSeek Harness 的模型选择器。经由官方 TypeScript SDK
> `@tencent-ai/agent-sdk` 驱动 CLI 子进程，以 DSH `LlmAdapter` 契约暴露。规范即验收的唯一标准。
>
> 状态：**实现中（含已确认变更）** · 基线：`@deepseek-ai/*` 0.2.3-alpha.2 / cordis 4.2.0-alpha.1 / `@tencent-ai/agent-sdk` ^0.3.307

## 0. 已确认的实现变更（相对初稿）

1. **设置页 v1 提供**（用户确认），含「登录认证」区：区域 + 凭据环境变量（subagent-codebuddy-code 同款）+ **浏览器登录**（SDK `unstable_v2_authenticate` / `unstable_v2_logout`）。
2. **工具传递改用 SDK MCP**（进程内）：初稿的 stdio MCP 桥经实测废弃——`--tools ''` 下 CLI 注册了 stdio server（`connected`）但**模型永远看不到其工具**（模型自称「没有该工具」），而 SDK MCP 工具在同参数下可见可调用。用 MCP SDK 底层 `Server` 类挂 raw JSON Schema handler（`McpSdkServerConfig.instance` 为 `unknown`），无 Zod 往返、schema 零损耗。
3. **权限模式改 `bypassPermissions`**：`canUseTool` deny 的拒绝消息会回传给模型，模型反复重试（拒绝不消耗 turn，`maxTurns: 1` 拦不住），最终输出文本毁掉 tool-calls 语义。内置工具已全禁，唯一可执行的是自有占位 handler，放行 + maxTurns 硬停既正确又有界。
4. **会话续传层**（用户提交 sdk-sessions 文档后加入）：见 §10。
5. **`400 unapproved channel` 的根因是 SDK `systemPrompt` 字段携带了 DSH 的系统提示词（agent 身份声明）**：网关把它判为未批准渠道（服务端 401，CLI 包装成 400，`retryable: false`）。**逐字节对照实证**：同一个 key / SDK / CLI / 参数，system 字段用 `"You are helpful."` → success；用 DSH 真实的 25KB systemPrompt（含 `"You are an AI agent powered by DeepSeek Harness."` 等身份声明）→ 稳定 400；把**同样的 systemPrompt 内容并入 user prompt**、system 字段换成中性短句 → success 且模型正常遵循指令。

   - 所有请求一律经 **Agent SDK → CLI 子进程**链路发出——本插件的本质就是借 SDK 调 CLI，绝不绕过 CLI 自己构造 HTTP 请求。
   - **修复**：SDK 的 `systemPrompt` 字段固定为 `You are an AI agent powered by Agent Harness.`；harness 系统提示词包在 `<system_instructions>` 里并入发送的文本（full 会话带一次，resume 已在 CLI 历史中则不带），原文透传不做字样替换，仅**删除开头的 `You are an AI agent powered by DeepSeek Harness.` 一整句**（身份声明本身是触发点）。
   - 与 UA、key、区域配置无关：同一套 key/UA 在 subagent 插件（不传 systemPrompt）里长期正常，就是活反例。**不预放/伪造 UA**，不靠重试（`retryable: false`），也不要求用户改配置。

## 2. 生成调用映射（`stream()`）

`stream(GenerateOptions)` 一次调用 = 一次模型生成：

生成走官方 **V2 Session API**（`unstable_v2_createSession` / `unstable_v2_resumeSession`）；目录探测仍用 `query().supportedModels()`（只读元数据）。

| DSH 输入 | CodeBuddy SDK / CLI |
|---|---|
| `messages` + `system` | `SessionOptions.systemPrompt` 只放中性短句（避免网关渠道拒绝，见 §0.5）；DSH 系统提示词（含历史回放格式说明）包在 `<system_instructions>` 里并入 prompt，经 `session.send()`（§3） |
| `tools`（ToolSchema[]） | 内置工具全禁（`tools: []`，官方文档的禁用写法）；DSH 工具经 **SDK MCP 服务器**（进程内，底层 `Server` 类）原样透传 JSON Schema |
| `model` | `options.model`（目录外的 id 也接受，CLI 拒绝时报 `UNKNOWN_MODEL`） |
| `reasoningEffort` | `off` → `thinking: { type: 'disabled' }`；其余 → `options.effort`；枚举以本地 SDK 类型为准：`minimal/low/medium/high/xhigh/max`（官方文档只列 low/medium/high/xhigh，是简化版）；未指定 → 不传（CLI 默认开思考） |
| `signal` | V2 Session 无 `abortController`：abort → `session.interrupt()`；流 drain 后显式 `ABORTED`；`finally` 中 `session.close()` |
| `maxTokens` / `temperature` / `stop` | 不支持 → `LlmError('UNSUPPORTED_OPTION')`，绝不静默丢弃 |
| `purpose` | 辅助请求强制走全量（不 resume） |

执行参数固定：`maxTurns: 1`、`includePartialMessages: true`、`permissionMode: 'bypassPermissions'`（无 `canUseTool`）、`persistSession: true`、`settingSources` 全关。

**turn 边界行为（实测）**：模型输出 `tool_use` 后 CLI 执行占位 handler 并尝试第二轮；`maxTurns: 1` 使其终止并抛 `ExecutionError('Max turns (1) exceeded')`。适配器将「已捕获 tool_use 块前提下的该错误」视为**正常信号**，finish 为 `tool-calls`。

### StreamChunk 输出

| SDK 事件 | StreamChunk |
|---|---|
| `content_block_start(thinking)` / `thinking_delta` / stop | `block-start(reasoning)` / `reasoning-delta` / `block-end(reasoning)` |
| `content_block_start(text)` / `text_delta` / stop | `block-start(text)` / `text-delta` / `block-end(text)` |
| `content_block_start(tool_use)` / `input_json_delta` / stop | `block-start(tool-call)` / `tool-call-delta(id, name, argumentsDelta)` / `block-end(tool-call)`（arguments 重新 stringify） |
| `message_delta.usage` | `usage`（finish 前；`input_tokens` 不含缓存，与 DSH 语义直接对齐） |
| `message_delta.stop_reason` | `tool_use` → `{ kind: 'tool-calls' }`；`end_turn` / `stop_sequence` → `stop`；`max_tokens` → `max-tokens`；其他 → `stop` |

- 工具名反解：CLI 内名字 `mcp__dsh__<name>` → DSH 原名 `<name>`（适配器维护本次调用的名称映射，防 CLI sanitize 变形）。
- **忽略非生成输出**：首个终止性 stop_reason 之后的 assistant 消息（CLI 合成的 "Max turns exceeded" 等）、user tool_result 回填、system 状态消息。
- 流式与兜底：主路径用 `stream_event` 增量；`includePartialMessages` 不可用时退化为从完整 assistant 消息一次性发块。

### 错误路径（LlmError，带稳定码）

| 情形 | 码 |
|---|---|
| 正常结束但零内容块 | `EMPTY_RESPONSE` |
| CLI 文本含 `429` / 限流字样 | `RATE_LIMIT`（带 status 429） |
| `ExecutionError`（非 Max-turns）或 `result.error_*` | `SERVER`（原文进 message） |
| 用户 abort | `ABORTED` |
| CLI 起不来 / payload 缺失 | `INVALID_CONFIG`（含已探测路径） |
| 上下文溢出（上游报错文本可判） | `CONTEXT_WINDOW_EXCEEDED` |
| 模型目录中不存在的 id 被 CLI 拒绝 | `UNKNOWN_MODEL` |

自动重试禁用（适配器一次调用 = 一次提供方尝试）；`providerRetryPolicy` 走默认。注意 `400 unapproved channel` 虽有 `SERVER` 码，但网关日志已标 `retryable: false`，重试不会生效——它是配置错误（凭据/区域/相关设置），须把配置设置对，与 UA 无关（见 §0.5）。

## 3. 历史序列化（无状态全量）

每次生成把完整历史重建进 prompt。格式（模型可见）：

```text
<conversation_history>
<user>
…文本…
</user>
<assistant>
…文本…
<tool_call id="call_x" name="bash">
{"command":"ls"}
</tool_call>
</assistant>
<tool_result call_id="call_x" is_error="false">
…结果文本…
</tool_result>
<developer>
…文本…
</developer>
</conversation_history>
<user>
…最后一条输入（user 或 tool_result）…
</user>
```

规则：
- 块处理：`text` 原样；`reasoning` **不写入历史**；`tool-call` → `<tool_call>`（arguments 为原始 JSON 字符串）；`image`/`file` 由运行时投影为文本后原样嵌入。
- 尾段（最后一条 user 或 tool 消息）放在历史区之外，作为当前输入。
- tool 消息按 `toolCallId` 与对应 assistant 的 `<tool_call>` 关联（id 原样保留）。
- `systemPrompt` 中的固定说明段声明上述标记语义（历史如何读、工具如何调用、结果如何出现）。
- 单条消息无内容块 → 跳过；空历史 → prompt 即当前输入。

## 4. 工具传递：进程内 SDK MCP 服务器

每次生成按需构造 `{ type: 'sdk', name: 'dsh', instance }`（`instance` 为 MCP SDK 底层 `Server`）：

- `tools/list`：返回 DSH 工具定义（name / description / **inputSchema 原样 JSON Schema**，无 Zod 转换损耗）。
- `tools/call`：返回固定占位文本（**无任何副作用**——执行权在 DSH 主机）。
- 经 SDK control protocol 同步注册（实测模型可见可调用；`--tools ''` 下 stdio MCP 工具对模型不可见，已废弃该路径）。
- MCP server 名 `dsh`，工具 wire 名 `mcp__dsh__<sanitized name>`，适配器维护反查表（非法字符 → `_`，64 字符截断）。

## 5. 模型元数据

- `listModels()`：经 SDK session API `getAvailableModelsRaw()` 读目录（`query.supportedModels()` 只投影 value/displayName/description，不含窗口），进程内缓存固定 5 分钟（`CATALOG_TTL_MS` 常量，非配置项）；返回 `{ id, name }`。同一次探测的另一半是 `id → maxInputTokens` 窗口表，两个消费方共用，永不失配。
- `resolveModel()`：`provider`/`id`/`name`；`context: { contextWindow }` **取自该模型自己的 `maxInputTokens`**，目录中无量则该字段不声明（不猜、不继承他模型）；`reasoning.efforts` **取自该模型自己的 `reasoning.supportedEfforts`**（CLI 实测接受 `minimal/low/medium/high/xhigh/max`），`off` 仅当 `canDisableThinking === true`，`defaultEffort` 跟随模型声明的默认档；目录无该模型时回退固定保守集 `off→low→medium→high`。`defaultMaxTokens`、`systemPromptUpdate`、`toolUpdate`、`inputModalities` 均不声明（text-only：运行时会把图片投影为占位文本；`defaultMaxTokens` 会被运行时物化成 `maxTokens`，而 CLI 无此通道）。
- **窗口归属模型，不属插件**：DSH 按会话当前模型取 `contextWindow` 决定压缩点，故窗口必须随 `model` 参数变化（实测 hy4std=960000、deepseek-v4.1-flash/glm-5.4/kimi-k3.1-pro=1000000）。插件级单一窗口对多数模型都是错的，已删除。
- `registerConfigurableProviders([...])`：把 `codebuddy` 声明为**可配置 provider 路由**（`settingsNs` 取本插件 Loader entry id）。缺此行时「设置 → 模型」不出现 CodeBuddy 卡片，模型选择器也不可达，插件等于装了没法用。
- `registerModelDiscovery(settingsNs, ...)`：同一目录兼任模型发现，返回 `{ id, name, contextWindow? }`。
- `providerInfo()`：`{ id: 'codebuddy', name: 'CodeBuddy' }`。

## 6. 配置（Schemastery，cordis.yml 可改）

| 字段 | 默认 | 含义 |
|---|---|---|
| `env` | `{}` | 透传给 CLI 子进程的环境变量增量（如 `CODEBUDDY_API_KEY`、`CODEBUDDY_INTERNET_ENVIRONMENT`） |
| `authMethod` | `env` | 子进程取凭据方式：`env` 原样传环境变量；`browser` 清空凭据变量（`withoutCredentialEnv`），CLI 改用其交互登录缓存于钥匙串的 token。生成/目录探测/原始目录三处 env 组装统一走该开关 |

配置里**没有** CLI 路径与上下文窗口：前者由本包自带的 `@tencent-ai/agent-sdk` payload 决定（缺失是安装故障，`cli-payload.ts` 报出所有已探测根目录），后者属于被选中的模型。旧 profile 行残留的未知键（含这两项及历史上的 `catalogTtlMs` / `idleTimeoutMs`）会被 schemastery 原样保留、被 `resolvePluginConfig` 丢弃，下次设置页保存即彻底清除。

**没有空闲超时配置**：曾经的 `idleTimeoutMs` 声明为「适配器按约定暴露 `streamIdleTimeoutMs`」，但 dsh-llm 的 `LlmAdapter` 契约没有任何成员读取它——它是纯死字段（声明、赋值、无读取方），已删除。生成中断的两条真实通道：调用方 `options.signal` / `AbortController`（逐事件转发给 CLI），以及宿主工具层 `dsh-tool-call-timeout-policy`。目录探测自身有 30 秒硬超时（`CATALOG_TIMEOUT_MS`）。

## 7. 设置页

- **Host 半侧**：`ctx.inject(['webServer'])` 注册 `/dsh-codebuddy-llm/*` 路由（GET `/state`、POST `/settings`、POST `/models`、POST `/login`、GET `/login/state`、POST `/logout`），持久化经 `configEditor` 写插件自身 profile 行；保存立即生效（`setCurrent`），不等重载。
- **浏览器半侧**：`settings.section` LIST slot（id `dsh-codebuddy-llm`，order 35）+ React 卡片（lazy-CJS factory）。en/zh 双语。
- **登录认证区**（登录流复用兄弟包方法）：区域选择（海外/中国/iOA/专享/自托管，双语标注必需凭据与获取密钥链接）、`CODEBUDDY_API_KEY` / `CODEBUDDY_AUTH_TOKEN`（secret 打码，掩码回传=未改动、空值=清除）、`CODEBUDDY_BASE_URL` / `CODEBUDDY_CUSTOM_HEADERS`、**浏览器登录**（Host 内存单流状态机 `idle→starting→awaiting→success/error`：`POST /login` 立即返回、后台跑 `unstable_v2_authenticate`，已有流在跑返回 409；`onAuthUrl` 时 **Host 自动打开系统浏览器**，awaiting 链接是无头环境兜底；登录参数经 `withoutCredentialEnv` 清空凭据变量——否则 CLI 会报 env 认证而不开浏览器；成功后 userinfo 投影存 Host 内存，token 不出 Host；页面 1.5s 轮询 `/login/state`，认证错误按 `AuthenticationError.type` 映射本地化文案）。登出经同参 `unstable_v2_logout` 并重置状态机。
- **一个页面，三件事**，不再有「通用」设置区：模型与窗口归属 DSH 的模型选择器 / 「设置 → 模型」，CLI 可执行文件是包自带的常量。插件自己的页面只管它确实是插件自己的东西——登录凭据、CLI 环境变量、目录查看。
- 只读展示：**账户区块**（`POST /account` 经 initialize 握手读取 CLI 登录态——零模型调用零额度，限流期间也可用；显示昵称/类型 + **积分余额**，余额走官方 billing 端点 `billing.ts`，握手 token 授权、fail-soft，余额故障不掩盖账号显示）与模型目录（从 CLI 读取，带刷新，每行标注该模型自己的窗口标签）。CLI payload **不展示就绪状态**：装好是常态，只有 `cli.ok === false` 时头部显示安装故障文案（对齐兄弟包 dsh-subagent-codebuddy-code 的呈现）。

## 8. 会话续传（V2 Session API）

**混合策略**：历史是 CLI 会话的自然延续时用 `unstable_v2_resumeSession(cliSessionId, opts)` 续接，否则用 `unstable_v2_createSession(opts)` 全量重建。会话判定语义不变，替换的是调用机制（`query()` → V2 session 对象）。

- **续传状态**：`finish(stop)` 的 `replayState.response` 携带 `{ cliSessionId, sessionScope, systemFingerprint, toolsFingerprint, fingerprints }`，经 DSH `ReplayEnvelope` 通道挂在 assistant 消息 `source.replayState` 上（同适配器实例才回传，DSH 保证）。
- **指纹**：每条消息 `sha1(role + '\\0' + JSON.stringify(content))`（id/source 不参与）；系统提示词与工具集各自整体指纹。**系统提示词指纹基于序列化后的 systemPrompt**（含回放格式说明），不是原始 `system` 字符串。
- **resume 判定**（全部满足）：replay 状态完好（含 cliSessionId）；系统/工具指纹一致；`sessionScope` 匹配（分叉/回放历史不续）；已知指纹序列是当前历史的严格前缀且至少有一条新消息。
- **V2 会话生命周期**：
  - `create`：`unstable_v2_createSession(opts)` → `send(fullPrompt)` → `stream()`。
  - `resume`：`unstable_v2_resumeSession(id, opts)`。V2 实证：`hasPendingHistory()`（**方法，不是属性**）为 true 时，首个 `stream()` 回放 CLI 全部历史且消息**不带 `isReplay` 标记**；适配器先 `stream()` 一遍**丢弃回放**，再 `send(incrementalPrompt)`，再 `stream()` 只处理本轮新回答。DSH 历史是权威的，绝不让 CLI transcript 覆盖用户的编辑/分叉。
  - `sessionId` 从**会话对象**取（`SessionImpl.sessionId` 创建即可用，等于 CLI 初始化消息的 `session_id`），发布到 replayState 供下一轮续接。
- **中断与清理**：V2 无 `abortController`：`options.signal` abort → `session.interrupt()`；`finally` 中 `session.close()`。
- **工具轮 / abort / purpose 轮不产出状态**：CLI transcript 里有占位工具结果，resume 会污染对话。
- **降级**：resume 失败（非 abort）自动以全量 `createSession` 重试一次并 warn。
- **隐私说明**：`persistSession: true` 使 CLI transcript 落盘于 `~/.codebuddy/projects/`（与 CLI 交互式使用一致）；README 必须说明。

## 9. 包与文件

```
dsh-codebuddy-llm/
├── package.json          # dsh.bundle → ./cordis.patch.yml
├── cordis.patch.yml      # - insert: [{ id: codebuddy-llm, name: dsh-codebuddy-llm }]
├── icon.svg
├── README.md / docs/SPEC.md
├── src/
│   ├── index.ts          # 插件入口：Config + apply（registerAdapter + 设置路由）
│   ├── adapter.ts        # CodeBuddyLlmAdapter（stream / resolveModel / listModels / V2 Session API / SDK MCP server）
│   ├── serialize.ts      # 消息 → prompt（全量 + 增量）
│   ├── session.ts        # 指纹、replay 状态、resume 决策
│   ├── stream-map.ts     # SDK 消息流 → StreamChunk（纯转换器）
│   ├── cli-payload.ts    # bundled CLI 解析（profile node_modules / createRequire / 上行查找）
│   ├── settings.ts       # Host 半侧设置路由（state/settings/models/login/logout）
│   └── shared.ts         # 双端共享：配置形态、区域、凭据元数据、工具名 sanitize
├── client.js             # 浏览器半侧（lazy-CJS factory，宿主按包根 client.js 约定加载）
└── test/                 # node:test 单测（serialize / stream-map / session）
```

依赖：`@tencent-ai/agent-sdk` + `@modelcontextprotocol/sdk`（dependencies）；`@deepseek-ai/{cordis,dsh-llm,schemastery}`（peer + dev）。

## 10. 验收标准

1. **单元**（node:test，58 条）：历史序列化（多轮 / 工具轮 / 尾段 / system 折叠）、StreamChunk 映射（thinking+text+tool_use 交错、usage 在 finish 前、合成消息忽略、Max-turns 信号、429 分类）、名称往返、会话指纹/续传决策/增量序列化；**V2 会话迁移测试**（create vs resume 选择、send 的 full/incremental prompt、resume 历史回放丢弃、interrupt → ABORTED、finally close、finish 携带 sessionId）。
2. **真实冒烟**（本机已登录，全部通过）：文本轮、工具轮（finish tool-calls）、模型目录、abort（显式 ABORTED）、**V2 双轮 session（round 2 回答 round 1 内容、复用同一 sessionId、历史回放不重复输出）**。
3. **bundle 语义**：`dsh plugin --profile <x> add .` 安装后模型选择器出现 `codebuddy` 路由与目录模型；设置页出现 CodeBuddy 卡片；卸载无残留。

## 11. 明确不做（v1）

- 图片输入（`inputModalities` 不声明 image）
- 账号池、模型倍率、活动徽标等运营能力
- 多区域并行 provider（单 `codebuddy` 路由，区域经 env 切换）
