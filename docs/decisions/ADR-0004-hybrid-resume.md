# ADR-0004 混合续传

状态：已采纳

## Context

全量请求每轮都把整段 DSH 历史序列化后发给 CLI，token 成本随对话线性增长。CLI 自己维护会话 transcript，`unstable_v2_resumeSession(sessionId)` 可以复用；但 DSH 历史是权威的：用户可能编辑、回退、分叉，CLI transcript 不能覆盖这些变化。V2 的 resume 还有一个观测事实：首次 `stream()` 会回放全部历史，且消息不带 `isReplay` 标记；`hasPendingHistory()` 是方法，可作为回放边界。

## Decision

采用混合策略：能证明是自然延续时 resume，否则全量重建。

1. 只有 `finish(stop)` 的纯文本轮发布 replay state；工具轮、abort、purpose 请求都不发布。
2. replay state 记录 `cliSessionId`、`sessionScope`、`systemFingerprint`、`toolsFingerprint`、逐消息指纹、`model`、可选 `effort`。
3. 逐消息指纹为 `sha1(role + '\0' + JSON.stringify(content))`；system 消息不参与逐条指纹，整体进入 `systemFingerprint`。系统指纹基于序列化后的 systemPrompt；工具数组顺序参与工具指纹。
4. resume 必须同时满足：state 完好；system/tools/model/effort 指纹一致；sessionScope 一致（两方都有值时）；已记录指纹是当前历史的严格前缀且至少有一条新消息。
5. resume 流程：`resumeSession` → `hasPendingHistory()` 为 true 时先 `stream()` 排空并丢弃回放（15 秒上限）→ `send(增量)` → `stream()` 只处理本轮新回答。增量从原始消息数组索引切片，包含 system 消息造成的偏移。
6. resume 失败且错误码属于 `SERVER` / `TRANSPORT` / `RATE_LIMIT` / `TIMEOUT` / `STREAM_CLOSED` / `EMPTY_RESPONSE`，且尚未产出任何 chunk 时，降级为一次全量重试并 warn；已产出 chunk 后不重放，避免重复输出。
7. 会话对象的 `sessionId` 在创建后即可用，作为下一轮的 `cliSessionId` 发布。

## Alternatives

- **永远全量**：正确、简单，但长对话每轮重复付费，且 prompt 体积随历史增长。
- **永远 resume**：编辑、回退、分叉、换模型/换 effort 都会污染对话；CLI transcript 会成为事实来源，违背 DSH 权威。
- **工具轮也 resume**：CLI transcript 里有占位工具结果，下一轮会把占位结果当成真实结果。
- **依赖 CLI 的 `isReplay` 标记**：观测显示回放消息不带该标记，无法区分回放与新回答。
- **把 transcript 复制到插件侧自行比对**：需要额外的存储、清理与并发控制，收益不抵复杂度。

## Consequences

- 纯文本长对话显著省 token；工具轮与辅助请求仍走全量，语义优先。
- 续传正确性依赖 CLI 的回放行为与 `hasPendingHistory()`；SDK 升级可能改变边界，`verify-sdk --live` 固定「回放恰好一次」。
- 回放排空本身要花时间与 token，且有 15 秒上限；超时会中断并降级全量。
- 换模型、换 effort、改系统提示词、改工具集都会强制全量；这是有意为之。
- transcript 落盘到 `~/.codebuddy/projects/`，属于隐私面，README 必须说明。
- replay state 随 assistant 消息走 DSH 的 ReplayEnvelope 通道，不进入插件全局内存；跨进程/跨实例不保证续传。

## Removal condition

满足任一条件即可简化或移除：

1. CLI 提供无状态的前缀缓存或「只发送增量、不用 transcript」的 API；或
2. SDK 提供可信的回放标记与稳定的会话失效信号，使回放排空不再需要猜测边界；或
3. DSH 提供 provider-neutral 的会话存储，适配器不再依赖 CLI transcript。

移除后必须保留「DSH 历史权威」这一不变量。
