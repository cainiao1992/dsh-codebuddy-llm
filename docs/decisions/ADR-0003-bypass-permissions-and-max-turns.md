# ADR-0003 绕过权限并用 maxTurns 1 终止

状态：已采纳

## Context

DSH 的一次生成必须是「模型回一条消息」；CLI 默认是持续执行的 agent loop，带内置工具和权限询问。适配器需要同时满足三件事：模型能发起工具调用、CLI 不执行任何真实工具、一次生成在模型给出工具调用后立刻结束。

曾尝试用 `canUseTool` 返回 deny 来阻止执行：拒绝消息会回传给模型，模型把它当成可修正的错误并反复重试；拒绝本身不消耗 turn，`maxTurns: 1` 也拦不住重试，最终输出文本会毁掉 tool-calls 语义。

## 观测（2026-11-30，CLI 2.187.0，internal）

- `tools: []` 让 SDK 传 `--tools ''`；提示模型执行 `date +%s` 时，模型明确回答「没有 Bash 工具」，assistant 消息没有 `tool_use`，CLI trace 也没有工具执行 span。
- 同一次生成的 `system:init.tools` 仍返回 **69 个产品工具注册项**（Agent/Read/Write/Edit/Bash/PowerShell/Glob/Grep/WebFetch/WebSearch/Task/…）。
- 结论：`init.tools` 是产品注册表，不是「已启用清单」；任何据此判定的 fail-closed 守卫都会误杀全部生成。
- 真实 DSH 运行观测（2026-11-30，同版本）：assistant 兜底重建路径上的 `tool_use` 可能报 DSH 原名（`bash`）而非 wire 名（`mcp__dsh__bash`）；同一次生成里 live smoke 看到的是 wire 名。故 tripwire 不能只认 `mcp__dsh__` 前缀，还必须放行本次请求声明的 DSH 工具名（原名与 sanitize 后形式，大小写敏感），否则合法调用会被误判为内置工具。

## Decision

1. `permissionMode: 'bypassPermissions'`，不挂 `canUseTool`。没有权限回调，也就不存在「拒绝—重试」循环。
2. `tools: []` 禁用 CLI 内置工具；DSH 工具只经进程内 SDK MCP 暴露（ADR-0002），handler 只有占位结果。
3. `maxTurns: 1` 作为硬终止：模型发出 `tool_use` 后 CLI 执行占位 handler 并尝试第二轮，CLI 以 `ExecutionError`（`error_max_turns` 或 `Max turns … exceeded`）结束。适配器把「已有 `tool_use` 前提下的该错误」视为正常结束，`finish` 为 `tool-calls`。
4. 隔离的执行层守卫是运行时 tripwire（`stream-map.ts`）：出现结构化的 `tool_use`，且名字既不以 `mcp__dsh__` 开头、也不在本次请求声明的工具名集合中时，本次生成立即以 `INVALID_CONFIG` 失败。只有「真的发生了」才触发，不受注册表影响；声明集合逐生成从 `GenerateOptions.tools` 构造，大小写敏感。
5. `system:init.tools` MUST NOT 被当作启用清单，也不得用于阻断生成；`onInit` 只用于记录 `session_id` 与一次性诊断日志。
6. `disallowedTools` 由 `sdk-compat.ts` 统一构造，把所有已知内置工具声明为 CLI 侧拒绝规则，作为 defense-in-depth。它是额外一层，不是隔离证明——tripwire 才是。

## Alternatives

- **`canUseTool` 返回 deny**：模型重试，拒绝不消耗 turn，最终输出被重试文本污染。
- **默认权限模式**：CLI 会等待无人回答的权限询问，生成挂起。
- **允许内置工具执行**：会在用户机器上产生真实副作用，且绕过 DSH 的工具权限与结果回填。
- **`maxTurns` 大于 1**：一次生成可能包含多轮工具执行，超出 LlmAdapter 语义，也让占位结果多次进入 transcript。
- **用 `system:init.tools` 做 fail-closed 校验**：实测 2.187.0 在 `tools: []` 下仍报告 69 个产品注册项，会误杀所有生成（见上节观测）。
- **只依赖 `tools: []`**：CLI 版本或参数变化时可能静默启用内置工具；因此需要运行时 tripwire 检查实际的结构化调用，而不是注册表。

## Consequences

- 安全边界不依赖 CLI 的权限系统，也不依赖 init 注册表，而依赖「内置工具被禁用 + 只暴露自有 MCP + maxTurns 1 + 运行时 tripwire」。
- init 是否携带 `tools`、携带多少内置工具名，都不再影响生成；代价是注册表不能作为早期告警，隔离由实际调用触发。
- `disallowedTools` 是 CLI 侧拒绝规则；若规则匹配语义变化，它可能失效，tripwire 仍然兜底。
- tripwire 的放行面严格等于「`mcp__dsh__*` + 本次声明的工具名」；CLI 若把某个内置工具报成与声明工具完全同名（大小写一致），该调用会被当作声明工具收下——这是名字层面的既有歧义，不引入新的执行能力。
- 没有人工审批环节；任何工具执行都发生在 DSH 宿主，且由 DSH 的策略决定。
- 与 CLI 的错误文本和 subtype 耦合：`error_max_turns` / `Max turns … exceeded` 被当作正常信号；CLI 改词会导致工具轮变成失败，单测用真实错误文案固定这一点。
- `maxTurns: 1` 也意味着模型不能在一次生成里连续调用多个工具轮；DSH 的循环会在下一轮生成里继续。

## Removal condition

满足任一条件即可重写：

1. SDK 提供真正的单轮生成 API（一次请求、一次回答，不带 agent loop）；或
2. CLI 提供「只允许 MCP 工具、禁止内置工具」的稳定开关，并能通过公开 API 验证实际工具集；或
3. DSH 的适配器契约改为允许 CLI 执行工具并回传真实结果（此时需要重新设计权限、超时与结果语义）。

在此之前，不得移除运行时 tripwire 与 `tools: []`；init 注册表本身不构成隔离。若未来 SDK 提供可信的「已启用工具」查询，可把注册表诊断替换成该查询，但 tripwire 仍应保留。
