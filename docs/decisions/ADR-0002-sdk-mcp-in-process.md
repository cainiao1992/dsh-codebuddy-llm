# ADR-0002 工具走进程内 SDK MCP

状态：已采纳

## Context

CLI 默认是一个带内置工具的 agent loop，而 DSH 的 `LlmAdapter` 只需要一次模型调用。必须让模型看到 DSH 的工具 schema，但不能让 CLI 执行这些工具。

最初的方案是 stdio MCP 桥：在 `tools: []` 禁用内置工具的同时，另起一个 stdio MCP server 注册 DSH 工具。观测结果是：CLI 日志显示 server `connected`，但模型始终看不到其中的工具，并声称没有该工具；在完全相同的参数下，SDK MCP（`type: 'sdk'`）的工具可见且可调用。该路径已被删除。

另一个约束是 schema 保真：`createSdkMcpServer()` + `tool()` 要求 Zod shape，会把 DSH 的 JSON Schema 做一次有损往返；而 `McpSdkServerConfig.instance` 在类型上是 `unknown`，底层 MCP `Server` 接受原始 `inputSchema` 对象。

## Decision

1. 每次生成按需构造 `{ type: 'sdk', name: 'dsh', instance }`，`instance` 是 MCP SDK 底层 `Server`。
2. `tools/list` 原样返回 DSH 的 name / description / inputSchema，不做 Zod 转换。
3. `tools/call` 只返回固定占位文本，明确说明工具由 DSH 宿主执行、真实结果随下一轮到达；handler 无任何副作用。
4. MCP server 按生成创建、按生成关闭，关闭有 5 秒上限；关闭失败不改变生成结果。
5. 工具 wire 名统一为 `mcp__dsh__<sanitized>`，适配器维护反查表；sanitize 后冲突在启动 CLI 前失败。

## Alternatives

- **stdio MCP 桥**：在 `tools: []` 下模型不可见，已实测废弃。
- **`createSdkMcpServer()` + Zod**：多一次 schema 往返，DSH 的联合类型、默认值、额外字段可能丢失；还需要把 JSON Schema 转成 Zod。
- **启用 CLI 内置工具**：执行权落到 CLI，DSH 的工具语义、权限与结果回填全部失效，还会产生真实副作用。
- **不暴露工具**：模型无法发起工具调用，DSH 的 tool-calls 流程不可用。
- **把工具 schema 写进 prompt 让模型输出 JSON**：需要自定义解析与纠错，偏离 provider 原生 tool_use 语义。

## Consequences

- 模型看到的 schema 与 DSH 声明逐字一致；工具调用以原生 `tool_use` 块返回。
- 工具不会在 CLI 内执行；占位文本可能进入 CLI transcript，因此工具轮不发布续传状态（ADR-0004）。
- 依赖 SDK 的 control protocol 与 `McpSdkServerConfig.instance` 的未类型化形状；SDK 升级时由 `verify-sdk` 与单测固定。
- 每次生成都新建 server，存在少量进程内开销；换来的是无跨轮状态与确定的清理边界。
- 工具名经过 CLI 侧 sanitize，适配器必须反解；重名会导致错路由，因此在启动前失败。

## Removal condition

满足任一条件即可移除：

1. SDK 提供原生「注册原始 JSON Schema 工具」的稳定 API，且不要求 MCP 包装；或
2. CLI 在 `tools: []` 下能可靠地把 stdio MCP 工具暴露给模型（需可复现的 live 证据）；或
3. DSH 改为由 CLI 直接执行工具并回传真实结果（届时占位 handler 与工具轮状态策略都要重写）。

移除时同步删除占位文本、wire 名反查与 MCP server 生命周期管理。
