# 排障手册

按「症状 → 原因 → 动作」组织。规范见 [`SPEC.md`](SPEC.md)，兼容性背景见 [`compatibility.md`](compatibility.md)。

## 生成报 `unsupported request option(s): maxTokens`

**原因**：旧版本把 `maxTokens` 当作 CLI 没有通道的字段直接拒绝（`UNSUPPORTED_OPTION`）。DSH 宿主在普通请求里也会物化 `maxTokens`，于是整轮生成失败。当前版本已改为上限提示，不再失败。

**动作**：

1. 确认加载的是当前版本；仍报该文案说明 profile 里还是旧代码，重启宿主后再试。
2. 当前行为：正整数经 CLI 的 `CODEBUDDY_CODE_MAX_OUTPUT_TOKENS` 转发，与宿主 / 配置里已有的同名值取小，只收紧、不突破模型自身的 `maxOutputTokens`；非法值（0、负数、`NaN`、非整数）只 warn 一次并忽略。
3. 不要为了绕过而删改 DSH 请求；`temperature` / `stop` 仍按设计拒绝（宿主默认不会发这两个字段）。

## 生成报 `400 unapproved channel`

**原因**：网关把请求判为未批准渠道。CLI 把服务端的 401 包装成 HTTP 400 并标记不可重试。常见触发是 `systemPrompt` 中携带了其他 agent harness 的身份声明；区域、key 类型、服务地址不匹配也会导致同类拒绝。不是 UA 问题，重试不会生效。

**动作**：

1. 检查 `config.env` 的 `CODEBUDDY_INTERNET_ENVIRONMENT` 是否与 key 所属区域一致（海外留空、中国区 `internal`、iOA `ioa`、专享 `cloudhosted`、私有化 `selfhosted` + `CODEBUDDY_BASE_URL`）。
2. 检查 `CODEBUDDY_API_KEY` / `CODEBUDDY_AUTH_TOKEN` 是否属于该区域；企业地址与自定义请求头是否完整。
3. 打开设置页的账户区块（`POST /account`）确认 CLI 当前登录态与区域一致。
4. 不要改 UA、不要靠重试、不要反复换 key。修正配置后重新生成。
5. 若中性 system 提示词的版本仍报该错，说明代码与本文不一致或网关策略变化；记录 SDK 版本、区域、错误原文，按 [`compatibility.md`](compatibility.md) 的 canary 流程复现。

## 账户面板显示的账户与生成实际使用的账户不一致

**原因**：生成在 `prepareCall` 时固化配置快照；`/account` 读取的是请求时刻的当前配置。设置在准备与派发之间变更时，本次生成仍用旧配置。另一个常见原因是登录页展示的是浏览器登录的 userinfo，而生成仍在使用 `config.env` 里的 API key：登录流程强制使用 browser 环境，但生成只在 `authMethod = browser` 时才清空凭据。

**动作**：

1. 保存设置后重新发起生成；进行中的生成不会切换配置。
2. 要用浏览器登录态生成，把 `authMethod` 切到 `browser`；要用 API key，切回 `env` 并确认 key 属于当前区域。
3. 清理不再使用的 `CODEBUDDY_API_KEY` / `CODEBUDDY_AUTH_TOKEN`（提交空值即清除），避免宿主环境或旧配置里的 key 覆盖登录态。
4. 用 `/account` 与登录状态机（`/login/state`）分别确认「CLI 当前账户」与「浏览器登录账户」，不要把两者当成同一个来源。

## 模型目录陈旧或缺少模型

**原因**：自动目录读取缓存 TTL 为 300 秒；设置页的「重新读取」调用 `/models` 并携带 `{ refresh: true }`，会清空缓存重新探测，不受 TTL 限制。`disabled: true` 的模型会被过滤。原始清单探测失败时会退回投影清单，此时可能没有窗口与推理档；两个来源都失败且原始探测有错误时才报 `TRANSPORT`。

**动作**：

1. 点设置页的「重新读取」强制刷新；只有自动读取（如模型发现）需要等待最多 5 分钟或重启宿主清空进程内缓存。
2. 确认 CLI payload 可用（`npm run verify-sdk` 的静态检查会解析并验证可执行）。
3. 确认 CLI 登录态与区域正确；目录探测与生成使用同一套 `childEnv`。
4. 查看 Host 日志中的 `could not read the raw model catalogue` / `could not read the projected model catalogue` warn；前者表示窗口与推理档缺失，后者表示连显示名都拿不到。
5. 如果目录为空但 CLI 有模型，检查是否所有模型都缺少显示文本且回退探测也失败；这类情况需要附日志与 SDK 版本排查。

## resume 失败、回退全量或输出重复

**原因**：续传要求系统提示词、工具集、模型、effort、会话 scope 全部一致，且历史是上一轮的严格前缀。编辑、回退、分叉、换模型、换 effort、改工具都会回到全量。工具轮、abort、purpose 请求从不发布续传状态。CLI transcript 被清理或 SDK 升级也可能让 resume 失效。

**动作**：

1. 看到 `resume of CLI session failed, retrying stateless` warn 是预期降级：适配器只重试一次全量，且只在尚未产出任何 chunk 时重试。
2. 编辑/分叉后回到全量是设计行为，不是故障。
3. 工具轮之后下一轮本来就不续传；不要期待 CLI transcript 里有占位工具结果还能复用。
4. 若出现重复输出，先确认是否在已产出 chunk 后仍从头重放（正常路径不会）；再跑 `npm run verify-sdk -- --live` 检查「回放恰好一次」。失败通常意味着 SDK/CLI 回放语义变了，需要锁定版本并修适配器。
5. 临时规避：新开会话或分叉历史（改变 scope / 去掉 replay state）会强制全量。

## 生成以 `Max turns (1) exceeded` 失败

**原因**：这是工具轮的预期终止信号。模型发出 `tool_use` 后，CLI 执行 MCP 占位 handler 并尝试第二轮，`maxTurns: 1` 让它以 `ExecutionError` 结束；适配器在已捕获 `tool_use` 时把它转成 `finish(tool-calls)`。只有在没有捕获到 `tool_use` 时，它才会作为真实错误上抛。

**动作**：

1. 工具轮看到该文本但界面正常完成，不需要处理。
2. 若它以错误形式出现，检查本轮是否真的产出了 `tool_use` 块；没有则是流映射或 CLI 事件形状变化。
3. 跑 `npm test` 的 stream-map 套件与 `npm run verify-sdk`；错误文本或 subtype 变化会先在这些检查里暴露。
4. 不要通过调大 `maxTurns` 规避；那会让一次生成包含多轮工具执行，破坏适配器语义。

## 生成报 `unexpected tool call outside the declared set: <name>`（`INVALID_CONFIG`）

**原因**：运行时 tripwire 捕获到结构化的 `tool_use`，且名字既不在 `mcp__dsh__*` 命名空间，也不是本次请求声明的 DSH 工具名（原名或 sanitize 后形式，大小写敏感）——即 CLI 在 `tools: []` 下仍然让模型调用了内置工具。注意 init 消息里出现内置工具名本身不是故障：CLI 2.187.0 的 `system:init.tools` 是完整产品注册表（69 项），不代表执行层启用。

**动作**：

1. 确认报错来自结构化 `tool_use` 块而不是模型文本；文本里自称执行命令不会触发 tripwire。
2. 记录 `resolveCodebuddyPayload()` 的输出（CLI 版本）与 `@tencent-ai/agent-sdk` 版本，并确认 `SessionOptions` 仍带 `tools: []` 与 `disallowedTools`。
3. 跑 `npm run verify-sdk -- --live`：tripwire 探针失败说明 CLI 不再遵守 `--tools ''`；先锁定版本，再按 [`decisions/ADR-0003-bypass-permissions-and-max-turns.md`](decisions/ADR-0003-bypass-permissions-and-max-turns.md) 复核隔离方案。
4. 不要调大 `maxTurns` 或放开内置工具绕过，那会破坏隔离与 tool-calls 语义。

## 浏览器登录不弹窗或登录失败

**原因**：Host 尝试用系统命令打开浏览器（macOS `open`、Windows `cmd start`、其他 `xdg-open`），无头/远程环境会失败，只保留页面链接。登录参数强制清空 API key / token；若配置或宿主环境仍提供这些凭据，CLI 可能直接走环境认证而不开浏览器。登录窗口默认 5 分钟。

**动作**：

1. 在页面使用 `awaiting` 状态的登录链接手动打开。
2. 确认设置页 `authMethod` 最终切到 `browser`，并清除配置里的 API key / token；登录流程本身已强制 browser 环境，但生成不会自动跟随。
3. `POST /login` 返回 409 表示已有流程在跑；等待、轮询 `/login/state`，或先 `POST /logout`。
4. 超时后重新发起；认证错误会带 `AuthenticationError.type`，页面按类型显示本地化文案。
5. 仍然失败时，用 `/account` 确认 CLI 是否已有登录态；必要时在官方 CLI 里先完成一次登录。

## pnpm 安装时提示忽略构建脚本（allowBuilds）

**原因**：git 安装拉取源码，包需要通过 `prepare` 构建 `lib/`；pnpm ≥ 10 默认拒绝依赖的构建脚本，首次 `add` 会失败并打印需要授权的包键。

**动作**：

1. 在 profile 的 `pnpm-workspace.yaml` 中加入 pnpm 打印的确切包键：

   ```yaml
   allowBuilds:
     dsh-codebuddy-llm: true
   ```

2. 重新执行 `dsh plugin --profile <name> add <spec>`。
3. 只对可信来源授权，并把 git 安装锁定到 commit（`github:owner/repo#<sha>`）。
4. 不想授权构建时，改用已构建的 tarball 或本地 checkout 安装。
5. 组合包成员变化后需要重启 profile；正在运行的 profile 保持启动时的 bundle 集合。

## 设置页保存返回 400 / 415 / 403

**原因**：

- 400：配置未通过 schema（例如 `authMethod` 不是 `env` / `browser`，或 `env` 的值不是字符串），或该 profile 没有可写的 Loader entry / `configEditor`，无法持久化。
- 415：`POST /settings` 的 `Content-Type` 不是 `application/json`。
- 403：请求不是来自 loopback。设置路由只接受本机请求。

**动作**：

1. 400：按错误文案修正字段；`canSave: false` 表示当前 profile 不能保存，只能改 `cordis.yml` 或换 profile。
2. 415：用设置页保存，或让客户端带上 JSON content-type。
3. 403：不要通过反向代理/远程地址访问设置路由；在本机打开 Harness。
4. 保存成功后配置立即生效（`setCurrent`），不需要重载插件。

## 余额显示 `unavailable`

**原因**：余额查询走未公开的 billing 端点，仅中国区网关存在；需要 initialize 握手返回的 uid/token。网络、区域、接口格式变化都会 fail-soft，且不会影响账户昵称与生成。

**动作**：

1. 确认账户区块能显示昵称/用户名；能显示说明握手成功，余额只是附加信息。
2. 确认区域为中国区（`internal`）且登录态有效；海外区没有该端点。
3. 不要把余额 `unavailable` 当成生成故障；生成走的是 CLI，与 billing 无关。
4. 接口变更时需要更新 `billing.ts` 的投影规则，不能靠猜测数值兜底。
