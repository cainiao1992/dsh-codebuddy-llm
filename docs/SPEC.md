---
status: active
version: 1.0.0
last-reviewed: 2026-11-30
owner: cainiao
---

# dsh-codebuddy-llm 行为规范

本文是验收的唯一规范来源。`MUST` / `MUST NOT` 是硬性要求，`SHOULD` 是默认做法、偏离须有理由。行为依据是 `src/**`；实现与本文冲突时，先修实现或本文，不得让两者长期分叉。历史观测与取舍分别记录在 [`compatibility.md`](compatibility.md) 和 [`decisions/`](decisions/)。

## 1. 范围与术语

本插件向 DeepSeek Harness 注册一个 `codebuddy` LLM provider 路由，经官方 `@tencent-ai/agent-sdk` 的 V2 Session API 驱动随 SDK 分发的 CodeBuddy CLI。插件不实现 agent loop，也不直接构造模型 HTTP 请求（唯一例外是余额只读查询，见第 10 节）。

- **一次生成**：一次 `LlmAdapter.stream()` 调用，对应一次 CLI 会话（新建或续传）与一次模型回答。
- **全量（full）**：把 DSH 历史序列化后整体发送给一个新建的 CLI 会话。
- **续传（resume）**：复用已有 CLI 会话，只发送 DSH 尚未见过的新消息。
- **replay state**：上一轮 `finish(stop)` 挂在 assistant 消息 `source.replayState` 上的适配器私有状态，用于判定下一轮能否续传。
- **purpose**：DSH 对辅助请求的分类标记；本适配器把它视为「不得续传、不得发布状态」。
- **CLI payload**：`@tencent-ai/agent-sdk` 包内 `cli/bin/codebuddy` 可执行文件，由 `cli-payload.ts` 解析。

生成只有 V2 Session 一条路径。`query()` 仅用于模型目录的投影回退探测（第 6 节），不得用于生成。

## 2. LlmAdapter 契约

插件以 `inject = ['llm']` 注册，适配器实例绑定 `codebuddy` 路由：

| 成员 | 要求 |
|---|---|
| `providerInfo` | MUST 返回 `{ id: 'codebuddy', name: 'CodeBuddy' }` |
| `listModels` | MUST 返回目录行 `{ provider: 'codebuddy', id, name, description? }`，顺序沿用 CLI 目录顺序 |
| `resolveModel` | MUST 返回 `provider` / `id` / `name`；`name` 取模型 id；窗口与推理档只能来自该模型自己的目录项（第 6 节） |
| `prepareCall` | MUST 在准备阶段固化配置快照与解析后的模型元数据；返回的 `stream` MUST 使用同一快照，设置页在准备与派发之间的修改不得混入本次生成 |
| `stream` | MUST 遵守 `options.signal`；成功时 MUST 恰好产出一个 `finish`，有 usage 时 MUST 在 `finish` 之前产出 |
| `providerRetryPolicy` | MUST 返回第 9 节的固定策略 |

启动时还必须：

- `registerAdapter(['codebuddy'], adapter)`。
- `registerConfigurableProviders` 声明 `codebuddy` 为可配置路由：`displayName` 为 `CodeBuddy`，`settingsNs` 取本插件 Loader entry id（缺失时用常量 `codebuddy-llm`），`settingsPath` 为空，`declared: false`，`nativeAuth.env` 为 `CODEBUDDY_API_KEY` / `CODEBUDDY_AUTH_TOKEN` 且 `oauth: true`。缺少该声明时设置页不出现 CodeBuddy 卡片，模型选择器不可达。
- `registerModelDiscovery` 用同一份目录返回 `{ id, name, contextWindow? }`；`contextWindow` 仅在该模型有窗口时出现。
- 宿主未挂载 `webServer` 时，适配器 MUST 仍可工作；设置路由只是可选表面。
- payload 不可用时 SHOULD 在启动日志给出 warn，而不是等到首次生成失败。

## 3. 生成映射

### 3.1 会话与固定选项

每次生成 MUST 使用官方 V2 API：`unstable_v2_createSession(options)` 或 `unstable_v2_resumeSession(sessionId, options)`。以下选项固定，不随请求变化：

| 选项 | 值 | 理由 |
|---|---|---|
| `maxTurns` | `1` | CLI 是 agent loop；单轮上限是终止信号 |
| `includePartialMessages` | `true` | 主路径依赖 `stream_event` 增量 |
| `permissionMode` | `'bypassPermissions'` | 不挂 `canUseTool`；拒绝会诱发模型重试，见 ADR-0003 |
| `tools` | `[]` | 禁用 CLI 内置工具 |
| `disallowedTools` | 已知内置工具名列表（`sdk-compat.ts` 统一构造） | CLI 侧拒绝规则，defense-in-depth；不得包含 `mcp__dsh__*` |
| `settingSources` | `[]` | 不加载文件系统设置，保持隔离 |
| `persistSession` | `true` | 续传依赖 CLI transcript 落盘 |
| `systemPrompt` | 中性短句 `You are an AI agent powered by Agent Harness.` | 网关拒绝其他 harness 的身份声明，见 ADR-0001 |
| `pathToCodebuddyCode` | `resolveCodebuddyPayload().path` | 只使用 SDK 自带 payload |
| `env` | `childEnv(config)`，并按本轮 `maxTokens` 叠加 `CODEBUDDY_CODE_MAX_OUTPUT_TOKENS` | 与目录、账户、登录共用同一套环境组装（第 7 节）；输出上限走 CLI 自己的环境变量通道 |

### 3.2 请求字段映射

| DSH 输入 | 处理 |
|---|---|
| `messages` + `system` | 序列化为一个 prompt（第 4 节）；DSH 系统提示词包在 `<system_instructions>` 中作为消息内容发送，仅全量轮且剥离后非空时携带 |
| `tools` | 非空时构造进程内 SDK MCP 服务器（第 5 节）；为空或缺失时不挂 MCP |
| `model` | 原样传给 `options.model`；目录外 id 也接受，由 CLI 拒绝后归类为 `UNKNOWN_MODEL` |
| `reasoningEffort = 'off'` | `thinking: { type: 'disabled' }` |
| `reasoningEffort` 其他值 | 传给 `options.effort`；只接受 `minimal` / `low` / `medium` / `high` / `xhigh` / `max` |
| `reasoningEffort` 缺失 | 不传，交给 CLI 默认 |
| `signal` | abort 时调用 `session.interrupt()`；流排空后 MUST 显式抛 `ABORTED`；`finally` 中等待中断完成并 `session.close()` |
| `maxTokens` | 正整数时作为输出上限提示转发到 CLI 子进程的 `CODEBUDDY_CODE_MAX_OUTPUT_TOKENS`：与宿主 / 配置里已有的同名值取小，超过 100k 截为 100k（CLI 通道上限）；非法值（0、负数、`NaN`、非整数）忽略并 per-adapter warn 一次；MUST NOT 让生成失败 |
| `temperature` / `stop` | MUST 抛 `UNSUPPORTED_OPTION`，不得静默丢弃 |
| `purpose` | 强制全量；不得续传，不得发布 replay state |

`temperature` / `stop` 与不支持的档位 MUST 在创建 CLI 之前失败；`maxTokens` 的非法值只忽略并记录，不得失败。`maxTokens` 是上限提示而非逐请求参数：该环境变量作用于本次 CLI 子进程内的多数请求（含 CLI 自身的压缩 / 摘要请求），只能收紧，不能突破模型自身的 `maxOutputTokens`。

全量轮发送前 MUST 仅删除系统提示词开头的 `You are an AI agent powered by DeepSeek Harness.` 一整句，其余原文透传，不做其他字样替换；剥离后为空时不发送 `<system_instructions>` 包装。resume 轮不重复发送系统提示词（它已在首轮 CLI transcript 中）。

### 3.3 流输出

| SDK 事件 | StreamChunk |
|---|---|
| `content_block_start(thinking)` / `thinking_delta` / `content_block_stop` | `block-start(reasoning)` / `reasoning-delta` / `block-end(reasoning)` |
| `content_block_start(text)` / `text_delta` / `content_block_stop` | `block-start(text)` / `text-delta` / `block-end(text)` |
| `content_block_start(tool_use)` / `input_json_delta` / `content_block_stop` | `block-start(tool-call)` / `tool-call-delta(…argumentsDelta)` / `block-end(tool-call)`；`arguments` 为累积后的完整 JSON 字符串 |
| `message_delta.usage` | 缓冲，`finish` 前产出 `usage` |
| `message_delta.stop_reason` | `tool_use` → `tool-calls`；`max_tokens` → `max-tokens`；其余（含 `end_turn` / `stop_sequence` / `null`）→ `stop` |

- 块索引 MUST 按流顺序由适配器重新分配，不直接使用 SDK 索引。
- `redacted_thinking` MUST 被跳过且不占用块索引。
- 工具名 MUST 反解：wire 名 `mcp__dsh__<name>` → DSH 原名；未知名字原样透传。映射来自本次请求的工具表，按 sanitize 后的 wire 名反查。
- 首个终止性 `stop_reason` 之后 MUST 忽略后续 assistant 消息（CLI 合成的提示）、user 工具结果回填、system / status 消息。
- 只要本轮出现过 `tool_use`，`finish` MUST 为 `tool-calls`，即使 CLI 在其后追加了另一个 `stop_reason`。
- 未收到任何 `stream_event` 时，SHOULD 从完整 assistant 消息一次性重建块（兜底路径）。
- 成功结束但没有任何内容块且没有工具调用时 MUST 抛 `EMPTY_RESPONSE`。
- 源在未产出 `finish` 的情况下结束（CLI 被杀、传输截断）MUST 抛 `STREAM_CLOSED`，不得当作成功，也不得产出伪 `finish`；成功必须恰好一个 `finish`。
- 退出时 MUST 调用源的 `return()` 释放子进程；无论正常结束、抛错或提前 break。

### 3.4 turn 边界

模型输出 `tool_use` 后，CLI 会执行 MCP 占位 handler 并尝试进入第二轮；`maxTurns: 1` 使其以 `ExecutionError`（subtype `error_max_turns`，或文本 `Max turns … exceeded`）终止。适配器 MUST 把「已捕获 `tool_use` 前提下的该错误」视为本轮正常结束，`finish` 为 `tool-calls`；其他错误仍按第 9 节抛出。

### 3.5 会话续传

只有 `finish` 原因为 `stop` 且本轮不是 purpose 请求时，适配器才 MUST 发布 replay state：

```ts
{
  response: {
    cliSessionId,      // 会话对象的 sessionId
    sessionScope,      // options.sessionId
    systemFingerprint,
    toolsFingerprint,
    fingerprints,      // 每条非 system 消息一个
    model,
    effort?,           // 未声明 effort 时省略
  }
}
```

- 指纹：每条非 system 消息 `sha1(role + '\0' + JSON.stringify(content))`；system 消息不参与逐条指纹，但整体进入 `systemFingerprint`。`systemFingerprint` 基于序列化后的 systemPrompt（含回放说明）。`toolsFingerprint` 基于本次工具声明，数组顺序参与指纹。model / effort 独立记录。
- 续传 MUST 同时满足：state 完好（含非空 `cliSessionId` 与两个指纹）；`systemFingerprint`、`toolsFingerprint`、`model`、`effort` 与本次一致；`sessionScope` 一致（两方都有值时）；state 挂在当前历史最后一条 assistant 消息上；已记录指纹恰好覆盖该 assistant 之前的非 system 消息（严格前缀）；其后至少有一条新的非 system 消息。
- 续传流程 MUST 为：`resumeSession` → `hasPendingHistory()`（方法，不是属性）为 true 时先 `stream()` 排空并丢弃 CLI 回放（15 秒上限）→ `send(增量 prompt)` → `stream()` 只处理本轮新回答。DSH 历史是权威的，CLI transcript 不得覆盖用户的编辑或分叉。
- 增量序列化 MUST 从「携带 replay state 的 assistant 消息的原始下标 + 1」开始：该 assistant 已在 CLI transcript 中，不得重发。不得按指纹条数推算下标（指纹不含该 assistant 本身）；下标为原始数组下标，包含 system 消息造成的偏移。
- 工具轮、abort、purpose 请求 MUST NOT 发布 replay state：工具轮的 CLI transcript 含占位工具结果，abort 轮没有可信完成边界，purpose 轮会把内部提示混入用户会话。
- resume 失败且错误码属于 `SERVER` / `TRANSPORT` / `RATE_LIMIT` / `TIMEOUT` / `STREAM_CLOSED` / `EMPTY_RESPONSE`、且尚未产出任何 chunk 时，MAY 降级为一次全量重试；只重试一次并 warn。已经产出 chunk 后 MUST NOT 从头重放（会重复输出）。其他错误 MUST 直接抛出。
- replay state 只对同一适配器实例的回放通道有意义；跨实例或跨进程不保证可续传。

## 4. 历史序列化

全量请求 MUST 每次从 DSH 历史重建 prompt，插件不维护跨轮对话状态。模型可见格式：

```text
<conversation_history>
<user>
…
</user>
<assistant>
…
<tool_call id="call_x" name="bash">
{"command":"ls"}
</tool_call>
</assistant>
<tool_result call_id="call_x" is_error="false">
…
</tool_result>
<developer>
…
</developer>
</conversation_history>
<user>
…最后一条输入…
</user>
```

规则：

- system 角色消息与一次性 `system` 参数 MUST 按出现顺序折入 systemPrompt，段间空行；`REPLAY_PREAMBLE` MUST 始终位于 systemPrompt 末尾，即使没有任何 system 文本。
- 历史中的 `reasoning` 块 MUST NOT 写入；`text` 块按内容顺序以空行连接；`tool-call` 渲染为 `<tool_call id name>`，arguments 保留原始 JSON 字符串；`tool` 消息渲染为 `<tool_result call_id is_error>`，其 `toolCallId` MUST 原样作为 `call_id`，与对应 assistant 的 `<tool_call id>` 关联。
- `developer` 消息只保留文本块；`tool-addition` / `tool-removal` 等簿记块 MUST 丢弃；无文本的 developer 消息跳过。
- `image` / `file` 块由 dsh-llm 请求装配投影为占位文本后以文本出现；适配器不接收原生图像或文件字节，序列化器只处理文本。
- 最后一条消息为 user 或 tool 时 MUST 放在历史区之外作为当前输入；tool 尾段保留 `<tool_result>` 标记。最后一条为 assistant 时留在历史区内。
- 历史区 MUST 只在至少有一条可渲染历史消息时出现；没有历史时 prompt 只有当前输入。
- 内容中的历史标记 MUST 被转义：仅把 `<conversation_history` / `<system_instructions` / `<user` / `<assistant` / `<developer` / `<tool_call` / `<tool_result` 的起始 `<` 替换为 `&lt;`（含对应的结束标签）；其他尖括号与 systemPrompt 原文不受影响。
- 无可见文本的消息 MUST 跳过；没有任何可见内容时 MUST 抛 `INVALID_REQUEST`（消息为空与非空使用不同文案）。
- 增量序列化 MUST 不包 `<conversation_history>`：CLI 已持有前文；中间新消息保留历史标记，最后一条按当前输入渲染；增量为空时 MUST 抛 `INVALID_REQUEST`。

## 5. 工具与 MCP

DSH 工具 MUST 通过进程内 SDK MCP 服务器暴露（`{ type: 'sdk', name: 'dsh', instance }`），服务器使用 MCP SDK 底层 `Server`：

- `tools/list` MUST 原样返回 DSH 的 name / description / inputSchema（JSON Schema），不得经 Zod 转换。
- `tools/call` MUST 只返回固定占位文本，不得产生任何副作用；工具执行权在 DSH 宿主，真实结果随下一轮消息到达。
- 服务器按生成创建、按生成关闭；关闭有 5 秒上限，关闭失败不影响生成结果。
- 工具 wire 名 MUST 为 `mcp__dsh__<sanitized>`：非 `[a-zA-Z0-9_-]` 字符替换为 `_`，sanitize 后的名字截断到 64 字符，空名回落为 `tool`。
- 本次请求内 sanitize 后重名 MUST 在启动 CLI 前抛 `INVALID_CONFIG`，不得把一个模型的调用错路由到另一个工具。
- 执行层守卫 MUST 是运行时 tripwire：任何结构化的 `tool_use`，其工具名既不以 `mcp__dsh__` 开头、也不在本次请求声明的 DSH 工具名集合中（原名与其 sanitize 后形式，大小写敏感）时，本次生成 MUST 以 `INVALID_CONFIG` 失败（`codebuddy: unexpected tool call outside the declared set: <name>`），并且会话 MUST 在 finally 中关闭。流式块与无 `stream_event` 时的 assistant 兜底块使用同一判定。声明集合 MUST 由本次 `GenerateOptions.tools` 构造并逐生成传入，不得使用全局或跨请求状态。
- `system:init.tools` MUST NOT 被当作「已启用清单」：CLI 2.187.0 在 `tools: []` 下仍返回完整产品注册表（69 个内置工具）。该字段只用于记录 `session_id` 与一次性诊断日志，不得阻断生成，也不得要求其缺失时 warn。
- `disallowedTools` SHOULD 由 `sdk-compat.ts` 统一构造并传入已知内置工具名。它是 CLI 侧拒绝规则，不是隔离证明，且 MUST NOT 包含 `mcp__dsh__` 前缀的名字——CLI 会把匹配的 MCP 工具从模型上下文中过滤掉。
- 模型在文本里自称执行了命令不构成工具调用；tripwire 只看结构化 `tool_use`。
- 内置工具 MUST NOT 被启用；MCP 占位结果 MUST NOT 被当作真实工具结果写入 DSH 历史。

## 6. 模型目录与窗口

- 目录主来源是 CLI 的原始模型清单（`getAvailableModelsRaw()`），它同时提供 id、显示名、`maxInputTokens` 与 `reasoning`；投影清单（`supportedModels()`）只在原始清单缺少显示文本或原始探测失败时作为回退。模型行与窗口 / 档位来自同一次探测、共用一份缓存。
- 目录探测 MUST 在返回前关闭 CLI 会话；原始清单方法不存在时该次探测失败并进入回退，不得让目录永久不可用。
- 原始清单中的 `disabled: true` 模型 MUST 被过滤；没有显示文本时用 id 作 name；两个来源都失败且原始探测有错误时 MUST 抛 `TRANSPORT`，不得把空目录当作真实结果缓存。CLI 确实没有模型时允许缓存空目录。
- 缓存：TTL 300 秒（常量，非配置）；并发读取 MUST single-flight 共享同一次探测；单次探测（含回退步骤）有 30 秒硬上限；失败 MUST NOT 写入缓存；`refresh()` 清除缓存后重新探测，但仍 single-flight。
- 调用方 abort MUST 让该调用方以 `ABORTED` 结束；探测本身超时 MUST 以 `TIMEOUT` 结束。首个发起探测的调用方 signal 控制该次探测；后续等待者 abort 只放弃自己的等待，不取消共享探测。
- `listModels()` MUST 返回 `{ provider, id, name, description? }`。
- `resolveModel()` 的 `context.contextWindow` MUST 只取该模型自己的 `maxInputTokens`（仅接受正整数）；目录中无窗口时 MUST NOT 声明该字段，不得继承其他模型或 provider 级默认值。
- `reasoning.efforts` MUST 取该模型自己的 `supportedEfforts`，按 `minimal` → `low` → `medium` → `high` → `xhigh` → `max` 排序；`off` 仅当 `canDisableThinking === true` 时出现；模型无任何档位时 MUST 回退到保守集 `off` / `low` / `medium` / `high`，不得输出空列表（空列表会让 dsh-llm 拒绝整个 provider 目录）。`defaultEffort` 仅当模型声明且落在可选集合内时出现。
- MUST NOT 声明 `defaultMaxTokens`、`systemPromptUpdate`、`toolUpdate`、`inputModalities`；`defaultMaxTokens` 会被运行时物化成每次请求的 `maxTokens`，适配器把该值当输出上限提示转发（第 3.2 节），不应由目录替 DSH 声明这个默认值。
- `/models` 默认读取同一份缓存；请求体为 `{ refresh: true }` 时 MUST 调用适配器的 `refreshCatalog()` 清空缓存并重新探测（设置页「重新读取」按钮即如此）。自动读取仍受 300 秒 TTL 约束，手动刷新绕过 TTL。

## 7. 配置

配置面只有两个字段：

| 字段 | 默认 | 含义 |
|---|---|---|
| `env` | `{}` | 传给 CLI 子进程的环境变量增量；覆盖同名宿主环境变量 |
| `authMethod` | `env` | `env` 原样传递凭据；`browser` 清空凭据变量，让 CLI 使用交互登录缓存的 token |

- 配置 MUST NOT 包含 CLI 路径、上下文窗口、目录 TTL、探测超时或空闲超时。CLI 路径由 SDK payload 决定；窗口属于模型；缓存参数是实现常量。
- `resolvePluginConfig` MUST 对任意输入返回完整配置并丢弃未知键（旧 profile 行可能残留 `catalogTtlMs`、`idleTimeoutMs` 等历史键）；保存时写回的配置只含 `env` 与 `authMethod`，因此下一次设置页保存会清除旧键。`validatePluginConfig` MUST 对 schema 不接受的值抛错，供 `/settings` 返回 400。
- `childEnv(config)` MUST 是唯一的环境组装入口：先取 `process.env`，再叠加 `config.env`（配置优先）；`authMethod === 'browser'` 时 MUST 把 `CODEBUDDY_API_KEY` 与 `CODEBUDDY_AUTH_TOKEN` 置为空串（CLI 视为未设置），包括来自宿主进程的同名变量。
- 生成、目录探测、账户探测、登录 / 登出 MUST 全部使用 `childEnv`，不得各自拼环境。
- 适配器 MUST NOT 伪造或改写 User-Agent；请求头由 CLI 自己拥有。`CODEBUDDY_CUSTOM_HEADERS` 等变量原样透传。
- 适配器不实现空闲超时；中断只来自 `options.signal`。宿主工具层的超时策略不属于本适配器。

## 8. 设置页与路由

Host 半侧在 `ctx.inject(['webServer'])` 中注册 `/dsh-codebuddy-llm/*`，所有路由随插件卸载释放。所有路由 MUST 只接受 loopback 请求（否则 403）；`POST /settings` MUST 要求 `application/json`（否则 415）；请求体上限 1 MB；响应 `no-store`；处理异常 MUST 返回 400 JSON。

| 方法与路径 | 行为 |
|---|---|
| `GET /state` | 返回打码后的配置、CLI payload 描述、区域与凭据元数据（`authOrder` / `authMeta` / `envKeys`）、`canSave` |
| `POST /settings` | schema 校验 → 掩码解析 → 经宿主 `configEditor` 写本插件 profile 行 → 再校验 → 立即 `setCurrent`；非法值 400，不写入；无 `configEditor` 时 `canSave` 为 false，保存请求 400 |
| `POST /account` | 用 `childEnv(current)` 走 initialize 握手读取 CLI 登录态；不产生模型调用、不消耗额度；返回账户投影与余额 |
| `POST /models` | 返回目录行、每行窗口标签、可选档位与默认档位；请求体 `{ refresh: true }` 时绕过缓存重新探测，否则读 TTL 缓存 |
| `POST /login` | 启动一次浏览器登录；已在 `starting` / `awaiting` 时返回 409；立即返回状态 |
| `GET /login/state` | 返回登录状态机与 auth URL |
| `POST /logout` | 取消当前登录并调用 SDK 登出（同一套区域 / 认证参数），重置为空闲 |

登录状态机 MUST 为 `idle → starting → awaiting → success | error`：

- 登录 MUST 在 Host 内存中单流运行；插件卸载、登出或新流程启动时取消旧流程。
- `onAuthUrl` 到达时 MUST 置为 `awaiting` 并由 Host 尝试打开系统浏览器（macOS `open` / Windows `cmd start` / 其他 `xdg-open`）；打开失败只保留页面链接。
- 登录参数 MUST 强制 `authMethod: 'browser'` 的环境（否则 CLI 报环境变量认证而不开浏览器）；区域映射为 `external` / `internal` / `ioa` / `cloudhosted`，`selfhosted` 传 endpoint（有值时），未知值回落 `external`。
- 区域列表 MUST 由 `shared.ts` 的 `REGIONS` 提供（海外 / 中国 / iOA / 专享 / 私有化），包含双语标签、必需 / 可选凭据与密钥链接；页面从 `/state` 渲染，不维护副本。
- 成功时只把 userinfo 投影（userId / userName / userNickname / enterprise）存入 Host 内存；token MUST NOT 返回浏览器。
- 认证错误 MUST 记录 `AuthenticationError.type` 供页面本地化；页面以 1.5 秒间隔轮询 `/login/state`。
- 凭据变量按 `CODEBUDDY_API_KEY`、`CODEBUDDY_BASE_URL`、`CODEBUDDY_AUTH_TOKEN`、`CODEBUDDY_CUSTOM_HEADERS` 的顺序展示；secret 变量为 `CODEBUDDY_API_KEY` 与 `CODEBUDDY_AUTH_TOKEN`，在 `/state` 中以 `__MASKED__` 返回；提交该掩码表示保留原值，提交空串表示清除，其他值表示替换。

浏览器半侧：

- 以包根 `client.js` 的 lazy-CJS factory 交付；只通过宿主提供的 React / locale 模块加载。
- MUST 注册 `settings.section` LIST slot，id 为 `dsh-codebuddy-llm`，order 35；en / zh 双语。
- 凭据顺序、文案、区域列表、密钥链接与凭据变量名（`envKeys`）MUST 从 `/state` 读取，页面不得自带副本。
- 页面只有一个 CodeBuddy 卡片，包含登录认证、CLI 环境变量、账户与模型目录；模型与窗口不在本页配置，归属 DSH 的模型选择器。
- CLI payload 正常时不展示「就绪」状态；仅 `cli.ok === false` 时展示安装故障文案。

账户与余额：

- 账户探测 MUST 走 CLI 的 initialize 握手（协议建链，不是模型调用），会话在返回前关闭；私有 `session.transport()` 的使用 MUST 隔离在 `sdk-compat.ts`。该握手不消耗模型额度；限流时返回 `rate-limited` 原因，而不是让生成失败。
- 账户投影 MUST 包含昵称 / 用户名 / 类型（存在时）与余额；未登录与限流使用不同 reason，原始错误文本截断后返回。
- 余额查询走 CodeBuddy 的 billing 端点（非 SDK 公开能力），用握手返回的 uid / token 授权；任何未知响应、单位、分页异常 MUST fail-soft 为 `unavailable`，不得猜测或返回错误数字；余额失败不得掩盖账户信息。

## 9. 错误与重试

错误 MUST 使用 dsh-llm 的稳定码，分类顺序固定：

| 情形 | 码 |
|---|---|
| 流迭代中的 abort / SDK AbortError；适配器显式 abort 路径 | `ABORTED` |
| 成功结束但零内容块且无工具调用 | `EMPTY_RESPONSE` |
| SDK 流在没有任何 `result` 的情况下结束（截断） | `STREAM_CLOSED` |
| 错误文本含 `unapproved channel` | `INVALID_CONFIG`（status 400） |
| 错误文本含 429 / rate limit | `RATE_LIMIT`（status 429） |
| 错误文本匹配上下文溢出 | `CONTEXT_WINDOW_EXCEEDED` |
| 错误文本匹配模型不存在 / 不支持 | `UNKNOWN_MODEL` |
| 其他含 HTTP 400 的错误 | `INVALID_CONFIG`（status 400） |
| 其他 `ExecutionError` / `result` 失败 | `SERVER` |
| SDK 流迭代中的非 LlmError 异常 | `TRANSPORT`（带 cause） |
| 不支持的请求字段 / 档位 | `UNSUPPORTED_OPTION` |
| 序列化后无可见内容 | `INVALID_REQUEST` |
| 出现非 `mcp__dsh__` 的结构化 `tool_use`、工具名冲突 | `INVALID_CONFIG` |
| 目录探测超时 / 调用方取消 | `TIMEOUT` / `ABORTED` |

- `error_max_turns` 先按 `ExecutionError.subtype` 判定；其余失败按文本分类。`error_max_turns` 在已出现 `tool_use` 时是正常的工具轮结束（第 3.4 节）。
- 适配器一次调用只做一次提供方尝试；重试由宿主按 `providerRetryPolicy` 执行：`maxRetries: 5`，仅针对 `EMPTY_RESPONSE` / `RATE_LIMIT` / `SERVER` / `STREAM_CLOSED` / `TIMEOUT` / `TRANSPORT`，初始 2 秒、上限 20 秒、抖动 0.2。`STREAM_CLOSED` 属于瞬时截断；若由调用方 abort 触发，适配器 MUST 归类为 `ABORTED` 而不是 `STREAM_CLOSED`。
- `400 unapproved channel` 是网关 401 的 CLI 包装，属于凭据 / 区域配置错误，MUST NOT 通过重试或伪造 UA 规避；必须修正配置。
- payload 解析失败是安装故障：启动时 warn，生成时抛出解析错误原文（含已探测根目录），不映射为可重试码。
- 会话创建与 `send()` 阶段的异常不经过流分类器，原样上抛；只有流迭代中的非 LlmError 异常被包装为 `TRANSPORT`。
- resume 降级是适配器内部的一次性回退（第 3.5 节），不属于宿主重试。

## 10. 隐私与安全边界

- 生成流量 MUST 全部经 Agent SDK → CLI 子进程发出；插件 MUST NOT 自行构造模型 HTTP 请求。唯一直接的 HTTP 调用是余额只读查询，且只从 Host 发出。
- 余额查询会把 CLI 握手返回的 Bearer token 与 uid 发往 CodeBuddy billing 端点；token / uid MUST NOT 出现在页面响应、日志字段或 replay state 中。浏览器只收到 `{ total, remaining, used, unit }` 或失败原因。
- 账户探测使用 SDK 的私有 `session.transport()`；该用法 MUST 只存在于 `sdk-compat.ts`，并由 `verify-sdk` 的 live 探针固定。公开 `Query.accountInfo()` 不可用：`Query` 无公开 `close()`，其 `AccountInfo` 不含 uid / token。
- `persistSession: true` 使 CLI 把 transcript 落盘到 `~/.codebuddy/projects/`；这是续传的前提，README MUST 告知用户。
- 配置中的凭据存放在插件 profile 的配置行；浏览器登录的 token 由 CLI 存入系统钥匙串。设置页只见掩码，browser 模式 MUST 同时清空配置与宿主环境中的凭据变量。
- `tools: []` 是请求而非保证；隔离的 fail-closed 边界是运行时 tripwire（出现非 `mcp__dsh__` 的结构化 `tool_use` 即 `INVALID_CONFIG`，第 5 节），`disallowedTools` 提供 CLI 侧拒绝规则作为额外一层。`system:init.tools` 是产品注册表，不能证明启用集。CLI 内置工具不得执行，MCP handler 不得有副作用。
- 设置路由虽然使用 `auth: 'anonymous'`，MUST 以 loopback 限制作为边界；不得暴露到非本机接口。
- replay state 只含会话 id、scope、指纹、model / effort，不含消息内容或凭据。

## 11. 验收

单元与静态检查（`npm test`、`npm run verify-sdk`）：

| ID | 验收内容 |
|---|---|
| AC-ADP-1 | 新请求走 create + 全量 prompt；自然续接走 resume + 增量 prompt |
| AC-ADP-2 | 指纹（system / tools / model / effort，scope 两方都有值时）任一变化或历史回退时回到全量；purpose 不续传不发布状态 |
| AC-ADP-3 | resume 失败且未产出 chunk 时只降级一次；已产出后不重放；请求构造错误不触发降级 |
| AC-ADP-4 | 固定 SessionOptions 形状正确；`maxTokens` 作为上限提示转发（与已有值取小、100k 截断），非法值忽略且只 warn 一次；`temperature` / `stop` 与不支持的 effort 抛 `UNSUPPORTED_OPTION` |
| AC-ADP-5 | 工具轮 finish 为 `tool-calls` 且不发布 replay state |
| AC-SER-1 | 全量格式：history 包装、尾段外置、tool_call / tool_result 关联、developer 文本、reasoning 丢弃 |
| AC-SER-2 | 标记转义覆盖 user / assistant / tool / developer，systemPrompt 不受影响 |
| AC-SER-3 | 空消息 / 空内容 / 空增量抛 `INVALID_REQUEST` |
| AC-STR-1 | thinking / text / tool_use 块映射与工具名反解 |
| AC-STR-2 | usage 在 finish 前；stop_reason 映射；max_tokens 映射 |
| AC-STR-3 | Max-turns 在已有 tool_use 时为正常结束；其他失败按 subtype / 文本分类 |
| AC-STR-4 | 首个终止 stop 后的合成消息被忽略；无 stream_event 时走兜底；退出释放源 |
| AC-MCP-1 | MCP 服务器暴露原始 JSON Schema；tools/call 只返回占位文本 |
| AC-MCP-2 | 非 `mcp__dsh__` 的结构化 `tool_use` 触发 `INVALID_CONFIG` 且会话关闭；init 注册表（含内置工具名或缺字段）不阻断生成 |
| AC-CAT-1 | TTL、single-flight、refresh、失败不缓存、abort / timeout |
| AC-CAT-2 | 原始目录优先；缺显示文本走投影回退；两个来源都失败且原始探测有错误时抛 `TRANSPORT` |
| AC-CAT-3 | 窗口 / 档位按模型解析；无窗口不声明；空档位回退保守集 |
| AC-CFG-1 | 默认值、未知键丢弃、非法值抛错 |
| AC-CFG-2 | `childEnv` 合并顺序与 browser 模式清空配置 / 宿主凭据 |
| AC-SET-1 | `/state` 掩码与 `canSave`；`/settings` 非法 400 且不持久化；掩码保留原值 |
| AC-SET-2 | 路由只接受 loopback；`/settings` 非 JSON 415 |
| AC-SET-3 | `/account` 使用组装后的环境；billing 失败不影响账户显示 |
| AC-ERR-1 | 400 unapproved channel → `INVALID_CONFIG` 400；429 → `RATE_LIMIT`；400 通用 → `INVALID_CONFIG` |
| AC-ERR-2 | 重试策略只覆盖瞬时码，不含配置错误 |
| AC-SEC-1 | 浏览器响应不含 token / uid；余额投影只含聚合数字或原因 |

人工验收（需要已登录的 CLI；会消耗额度，不进 CI）：

| ID | 内容 |
|---|---|
| AC-LIVE-1 | 文本轮正常结束；工具轮 finish 为 `tool-calls`；`tools: []` 下诱导使用 Bash 时无结构化内置 `tool_use`（tripwire 探针） |
| AC-LIVE-2 | 目录可读；abort 显式得到 `ABORTED` |
| AC-LIVE-3 | 连续两轮纯文本会话：第二轮回答第一轮内容，复用同一 CLI sessionId，回放不重复输出 |
| AC-LIVE-4 | `npm run verify-sdk -- --live` 全部通过（含私有 transport 探针） |
| AC-BUNDLE-1 | `dsh plugin --profile <name> add .` 后模型选择器出现 `codebuddy` 与目录模型，设置页出现 CodeBuddy 卡片；移除后无残留 |

数量不写入规范；以命令输出为准。

## 12. 明确不做

- 图片 / 文件原生输入（text-only；运行时投影为占位文本）。
- 账号池、模型倍率、活动徽标等运营能力。
- 多区域并行 provider；只有单个 `codebuddy` 路由，区域经环境变量切换。
- 绕过 CLI 直接构造模型 HTTP 请求。
- CLI 路径设置、provider 级上下文窗口、目录 TTL / 超时设置。
- `query()` 生成路径。
- 伪造 User-Agent 或任何规避网关渠道校验的手段。
- 空闲超时配置。
- 在 CLI 内执行 DSH 工具；MCP handler 只有占位结果。
- 跨进程共享适配器内存状态；续传状态只经消息 replayState 传递。
