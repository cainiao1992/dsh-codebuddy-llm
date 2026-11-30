# ADR-0005 配置面收敛与模型目录

状态：已采纳

## Context

旧配置面混入了实现细节与死字段：CLI 路径、上下文窗口、目录 TTL、空闲超时都曾出现在 profile 或常量里。CLI 路径由本包自带的 SDK payload 决定，让用户配错只会把安装故障变成传输错误；上下文窗口属于被选中的模型，provider 级单一窗口对窗口跨度很大的混合模型目录必然错误；`idleTimeoutMs` 没有任何读取方，是纯死字段。

模型目录也有两个问题：投影清单 `supportedModels()` 只有 id/displayName/description，没有窗口；原始清单 `getAvailableModelsRaw()` 才带 `maxInputTokens` 与 `reasoning`。每次生成或每次页面读取都启动 CLI 探测则成本过高，并发读取还会重复起进程。

## Decision

1. 配置面只保留 `env` 与 `authMethod` 两个字段；未知键由 `resolvePluginConfig` 丢弃，旧 profile 残留键在下次保存时清除。
2. 所有 CLI 子进程共用 `childEnv(config)`：先取宿主环境，再叠加配置；browser 模式把凭据变量置空（包括宿主环境中的同名变量）。生成会话在此之上把本轮的 `maxTokens` 作为只收紧的上限提示写入 `CODEBUDDY_CODE_MAX_OUTPUT_TOKENS`（与已有值取小）；该变量没有独立配置字段（仍可经 `env` 传入），也不改变 `temperature` / `stop` 的拒绝策略。
3. 目录以原始清单为主来源，投影清单只在缺显示文本或原始探测失败时回退；原始清单提供 id、名称、窗口与推理档。
4. 目录缓存 TTL 300 秒，并发读取 single-flight，单次探测（含回退）30 秒上限；失败不写入缓存；`refresh()` 清缓存后重新探测。
5. 窗口与推理档按模型解析，不声明 provider 级默认值；无窗口时不声明，无档位时回退保守集。
6. `/settings` 严格校验，非法值返回 400，不静默归一化。

## Alternatives

- **把 CLI 路径暴露为设置**：用户可以指向任意二进制，插件无法保证协议兼容；安装故障应报错并指向 payload。
- **provider 级上下文窗口**：对混合目录必然错误，且 DSH 按会话当前模型压缩，窗口必须随模型变化。
- **把 TTL / 超时暴露为设置**：用户通常没有调优依据，错误值会造成目录长期陈旧或频繁起 CLI；保持常量更容易推理。
- **只读投影清单**：拿不到窗口与推理档，模型选择器无法给出正确预算。
- **每次读取都探测**：成本高、并发重复；页面刷新会频繁起 CLI。
- **失败也缓存**：一次瞬时故障会让目录空置整个 TTL；必须让下一次读取可以重试。

## Consequences

- 配置页与 `cordis.yml` 只有两个键，迁移成本低；旧键不会报错，但也不再生效。
- 目录最多陈旧 5 分钟；设置页的「重新读取」在 TTL 内仍读缓存，因为路由不调用 `refresh()`。需要强制刷新时只能等 TTL 或重启宿主；这是当前已知限制。
- 原始探测失败时降级为投影清单：模型仍可选，但窗口与推理档缺失，`resolveModel` 不声明窗口、使用保守档位。
- single-flight 意味着第一个调用方的 signal 控制探测；其他等待者 abort 只放弃自己的等待，不会取消共享探测。
- 空档位回退到保守集，避免单个模型让 `buildModelCatalog` 的 `Promise.all` 拒绝整个 provider 目录。
- 余额查询是配置面之外的只读补充，失败不影响生成与账户显示（见 SPEC 第 8 节）。

## Removal condition

满足任一条件即可简化：

1. DSH 提供共享的模型注册表，provider 不再各自探测与缓存；或
2. CLI 提供廉价、稳定的进程内目录 API（不需要起子进程），TTL 与 single-flight 可以删除；或
3. 目录开始保证所有模型都带窗口与推理档，回退逻辑可以移除。

在此之前，不得重新引入 provider 级窗口、CLI 路径设置或可配置 TTL。
