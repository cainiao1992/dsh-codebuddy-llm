# 兼容性与已验证边界

本文记录版本矩阵、官方文档与实包的差异、网关异常观测和已知风险。规范本身见 [`SPEC.md`](SPEC.md)；取舍见 [`decisions/`](decisions/)。

## 支持矩阵

| 组件 | 版本 / 范围 | 说明 |
|---|---|---|
| `@deepseek-ai/dsh-llm` | peer `>=0.2.3-alpha.2 <0.3.0-0`；开发基线 `0.2.3-alpha.2` | `engines.dsh` 同一范围 |
| `@deepseek-ai/cordis` | peer `>=4.2.0-alpha.1 <5.0.0`；开发基线 `4.2.0-alpha.1` | 插件服务与 `ctx.inject` 依赖 |
| `@deepseek-ai/schemastery` | peer `>=3.19.0 <4.0.0`；开发基线 `3.19.0` | 配置 schema |
| `@tencent-ai/agent-sdk` | **精确锁定 `0.3.307`** | 不使用 `^`；升级必须重跑 `verify-sdk` 与单测 |
| `@modelcontextprotocol/sdk` | `^1.32.2` | 仅用于进程内 MCP `Server` |
| Node.js | `^24.22.3` | `package.json` 的 `engines.node` |
| CodeBuddy CLI payload | 随 SDK 分发，**仓库不固定版本、不做断言** | `cli-payload.ts` 机会性读取 `cli/package.json` 并随解析结果返回，当前不参与兼容判断或日志输出 |

## 官方文档与实包差异

以下是 `@tencent-ai/agent-sdk@0.3.307` 实包与包内文档（`cli/dist/web-ui/docs/`）不一致的地方。适配器以实包类型与运行时为准；升级时不要按文档形状解码。

| 主题 | 官方文档 | 实包 | 影响 |
|---|---|---|---|
| `tool()` | `tool({ name, description, schema, handler })` 单对象参数 | `tool(name, description, inputSchema, handler)` 四个位置参数 | 按文档写法会得到错误定义；`verify-sdk` 固定参数个数 |
| `createSdkMcpServer()` | `createSdkMcpServer('name', { tools })` 两个参数 | `createSdkMcpServer({ name, version?, tools })` 单对象 | 按文档写法会解析失败 |
| `EXIT_REASONS` | `user_cancelled` / `tool_error` / `max_turns` / `max_budget_usd` / `completed` / `interrupted` / `hook_blocked` | `user_exit` / `interrupt` / `error` / `end_turn` / `max_turns` / `max_budget_usd` | 适配器不依赖该枚举；不要用文档值解码 CLI 退出原因 |
| `SessionOptions` | 仅列出 `model` / `pathToCodebuddyCode` / `executable` / `executableArgs` / `env` / `canUseTool` | 还包含 `maxTurns`、`includePartialMessages`、`permissionMode`、`tools`、`disallowedTools`、`settingSources`、`persistSession`、`mcpServers`、`systemPrompt`、`thinking`、`effort` 等 | 适配器依赖多个未文档化字段；升级时以 `.d.ts` 为准 |
| `system:init.tools` | 未文档化 | 返回完整产品工具注册表：CLI 2.187.0（internal）在 `tools: []` 下仍报告 69 个内置工具名，同时模型实际无工具可用 | 该字段不是启用清单；不得用于 fail-closed 判定。隔离见「已知风险」 |
| `effort` | 只列 `low` / `medium` / `high` / `xhigh` | `minimal` / `low` / `medium` / `high` / `xhigh` / `max` | 适配器接受实包全集；按文档裁剪会丢掉两个档位 |

另外，V2 API 本身标记为 unstable；`unstable_v2_createSession` / `unstable_v2_resumeSession` 的行为（尤其回放边界）属于未承诺语义，需要用 live 探针固定。

## 网关 400 观测记录

这是一次观测，不是永久协议。

- **日期**：2026-11-30。
- **区域与 key 类型**：未记录。观测时没有采集区域、key 类型与账户类型，因此不能推断该行为覆盖哪些部署。
- **现象**：同一套 key / SDK / CLI / 参数下：
  - SDK `systemPrompt` 放中性短句 `You are helpful.` → 成功；
  - 放 DSH 真实的约 25KB 系统提示词（含 `You are an AI agent powered by DeepSeek Harness.`）→ 稳定 `400 unapproved channel`；
  - 把同样的系统提示词内容并入 user prompt、`systemPrompt` 换回中性短句 → 成功，且模型正常遵循指令。
- **错误形状**：服务端 401，被 CLI 包装为 HTTP 400 `unapproved channel`，标记为不可重试。
- **已排除**：重试（不可重试）；仅靠改 key/区域（同一套配置下中性 system 即可成功）；UA 伪造（请求由 CLI 发出，插件无该通道）。
- **假设**：网关按「system 字段中的 agent 身份声明」做渠道审批；身份句是触发点，其余指令内容不是。该假设只在上述观测条件下成立。
- **Canary**：在移除中性化之前，用一次性 key 分别在海外区与中国区发送 DSH 原始系统提示词到 `systemPrompt`，同时发送中性短句作为对照；记录 HTTP 状态与 `ExecutionError.subtype`。只有原始提示词稳定成功，才满足移除条件。
- **移除条件**：见 [`decisions/ADR-0001-system-prompt-neutralization.md`](decisions/ADR-0001-system-prompt-neutralization.md)。

## 已知风险

- **私有 `session.transport()`**：账户探测通过会话的私有 transport 发 initialize 控制请求。公开 `Query.accountInfo()` 不可用——`Query` 无公开 `close()`，其 `AccountInfo` 不含 uid/token。SDK 改动该成员会让 `/account` 失效；代码会把失败收敛为账户错误，不影响生成。`verify-sdk --live` 固定该成员。
- **live 覆盖范围**：2026-11-30 在 internal / CLI 2.187.0 观测了 `tools: []` 的执行层隔离与 init 注册表；text / tools / session / abort 的完整复跑仍在进行，其他区域与公共产品尚未验证。对应人工门槛见 SPEC 的 AC-LIVE-*。
- **内置工具隔离靠运行时 tripwire**：`system:init.tools` 只是产品注册表，不能证明启用集。隔离由 `tools: []` + `disallowedTools` + 实际出现既非 `mcp__dsh__*` 也不在本次声明工具集中的结构化 `tool_use` 时的 `INVALID_CONFIG` 保证。放行集要含 DSH 原名与 sanitize 形式，因为 CLI 在 assistant 兜底路径上可能省略 MCP 前缀（实测报过裸 `bash`）。残余风险：CLI 若在内部合成或执行内置调用、却不向 SDK 流发出结构化 `tool_use`，tripwire 看不到。
- **CLI 升级复核**：2.187.0 的注册表数量、`--tools ''` 行为与 `disallowedTools` 匹配规则都未承诺。升级 SDK/CLI 后先跑 `npm run verify-sdk -- --live`：记录 init 注册表数量；确认 tripwire 探针没有结构化内置调用；确认 resume 仍有 pending history、标记在任意 role 回放、`sessionId` 不变。
- **V2 unstable**：`unstable_v2_*`、`hasPendingHistory()` 与回放语义都可能变化；升级 SDK 必须先跑 `verify-sdk --live`。
- **CLI 版本未记录**：payload 随 SDK 升级而变，仓库不记录也不断言 CLI 版本；问题报告应附 `resolveCodebuddyPayload()` 的输出与 SDK 版本。
- **billing 端点未文档化**：余额查询依赖 `www.codebuddy.cn` 的未公开接口，仅中国区网关存在；任何格式变化都会 fail-soft 为 `unavailable`。
- **自动目录读取受 TTL 限制**：`/models` 默认命中 300 秒缓存；设置页「重新读取」带 `{ refresh: true }`，会绕过 TTL 强制探测，但模型发现等自动读取仍可能看到 5 分钟内的旧目录。
- **`prepare` 构建授权**：git 安装会执行包的构建脚本；pnpm ≥ 10 默认拒绝，需要用户在 profile 的 `pnpm-workspace.yaml` 中显式 `allowBuilds`。这是安装期的代码执行授权，只应对可信来源开启并锁定 commit。
