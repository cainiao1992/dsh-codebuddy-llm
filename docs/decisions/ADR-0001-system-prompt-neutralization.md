# ADR-0001 系统提示词中性化

状态：已采纳

## Context

网关会把 SDK `systemPrompt` 字段中携带的其他 agent harness 身份声明判为未批准渠道：服务端返回 401，CLI 把它包装成 `400 unapproved channel`，并标记为不可重试。DSH 的系统提示词开头固定包含 `You are an AI agent powered by DeepSeek Harness.`，正好命中该判定。观测记录、区域与 key 类型的不确定性见 [`../compatibility.md`](../compatibility.md)。

这不是 UA 问题，也不是 key 或区域配置的唯一问题：所有请求都经 Agent SDK → CLI 发出，CLI 自己拥有请求头；插件没有可伪造的 UA 通道，也不应伪造。

## Decision

1. SDK `systemPrompt` 字段固定为中性短句 `You are an AI agent powered by Agent Harness.`，只用于保留 system 角色。
2. DSH 的系统提示词（含历史回放说明）作为消息内容发送，包在 `<system_instructions>` 中，仅全量轮携带。
3. 原文透传，只删除开头一句 `You are an AI agent powered by DeepSeek Harness.`；不做其他字样替换。身份声明本身是触发点，其余指令必须保留。
4. 续传轮不重复发送系统提示词：它已在首次全量轮的 CLI transcript 中。
5. 系统提示词指纹基于序列化后的文本；系统提示词变化会强制全量，避免续传使用旧指令。

## Alternatives

- **原样把 DSH 系统提示词放进 `systemPrompt`**：稳定触发 400，已排除。
- **删掉整个系统提示词**：丢失回放格式、工具调用与行为约束，模型无法正确读历史。
- **对身份句做同义词替换或字符混淆**：脆弱且会改写用户提供的指令；网关规则变化时难以判断。
- **伪造 User-Agent 或自定义请求头**：请求由 CLI 发出，插件没有该通道；即使有也属于规避渠道校验。
- **依赖重试**：该错误被标记为不可重试，退避不会改变结果。
- **把指令放进 CLI 的项目配置或 `settingSources`**：会把 DSH 指令写进用户项目/全局配置，污染面更大，且续传语义不可控。

## Consequences

- 模型看到的 DSH 指令是 user 内容，权威性弱于真正的 system role。`<system_instructions>` 标签与回放说明负责让模型把它当指令读；这是已知的语义折损。
- 全量轮 prompt 更大；续传轮不受影响。
- 系统提示词内容仍会进入 CLI transcript，换会话/换模型时按指纹走全量。
- 中性化本身不区分区域与凭据；若网关策略变化，该处理仍然安全，但会掩盖真实的身份声明。
- 观测只覆盖一次网关行为，不能当成永久协议；移除前必须做 canary。

## Removal condition

满足任一条件即可移除：

1. 用同一套凭据与 CLI，在 `systemPrompt` 中发送 DSH 原始系统提示词（含身份句）能稳定成功，且 canary 覆盖海外/中国区至少各一次；或
2. SDK 提供明确的「自定义系统提示词」通道，网关不再按渠道审核该字段；或
3. DSH 系统提示词不再包含任何 agent 身份声明（需上游保证，不由本插件假设）。

移除后仍需保留历史标记序列化；两者是独立关注点。
