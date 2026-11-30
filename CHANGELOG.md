# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Changed

- Generation now runs exclusively through the Agent SDK V2 session API; the legacy `query()` generation path is removed.
- Resume state is published only for `stop` finishes; auxiliary (`purpose`) requests always run stateless and publish no state.
- Resume fingerprints now cover the serialized system prompt, tool set, model and reasoning effort.
- Harness tools are delivered through an in-process SDK MCP server with raw JSON Schema; the stdio MCP bridge is removed.
- CLI child environment assembly is centralized in `childEnv`, and browser auth mode now blanks credential variables inherited from the host process as well.
- Model catalogue reads the raw roster first (`maxInputTokens` and reasoning metadata included); the projected list is only a fallback.
- Error classification prefers the structured `error_max_turns` subtype and treats `400 unapproved channel` as non-retryable `INVALID_CONFIG`.
- The provider retry policy retries transient faults up to five times and never retries configuration errors.
- Resume failure degrades to exactly one stateless attempt, and only while no chunk has been emitted.
- `/settings` rejects schema-invalid submissions with HTTP 400 instead of normalizing them away.
- `POST /models` accepts `{ refresh: true }`; the settings page's reload button bypasses the 300 s catalogue TTL, while automatic reads still use the cache.
- The settings page reads credential variable names from `/state` (`envKeys`) instead of hardcoding them.
- Packaging builds once through `prepare`; the duplicate `prepack` hook is removed.
- CI now fails when `package-lock.json` drifts from `package.json`.

### Fixed

- `maxTokens` no longer fails a generation with `UNSUPPORTED_OPTION`. DSH materializes it on ordinary requests even when the adapter declares no `defaultMaxTokens`, so a positive integer now rides the CLI's documented `CODEBUDDY_CODE_MAX_OUTPUT_TOKENS` env (the tighter of the request, any configured cap, and the CLI's 100k channel ceiling), while invalid values are ignored with one warning per adapter. `temperature` and `stop` remain rejected.
- The runtime tool tripwire now admits this request's declared DSH tool names (original or sanitized form, case-sensitive) in addition to the `mcp__dsh__*` namespace: the CLI can report a bare `bash` on the assistant-rebuild path, which previously failed the generation with `INVALID_CONFIG`. Undeclared built-ins still fail closed.
- History serialization escapes marker syntax in model-visible content, so messages cannot forge role or tool boundaries.
- Tool names that collide after CLI sanitization now fail the request before a CLI run starts.
- Built-in tool isolation no longer trusts `system:init.tools`: CLI 2.187.0 reports its whole product registry (69 built-ins) there even under `tools: []`, so the list is diagnostic and never aborts a generation.
- A structured `tool_use` outside the `mcp__dsh__*` namespace and this request's declared tool names now fails the generation with `INVALID_CONFIG`, and the CLI session is closed by the adapter's cleanup path.
- Known built-in tools are also passed through `disallowedTools` as defense in depth; no deny rule may match the harness MCP namespace.
- `verify-sdk --live` resume probing no longer requires the model to echo the marker: it checks any role in the replayed history plus the pending-history boundary and session id.
- `verify-sdk --live` replaces the init tool-list assertion with a recorded registry count and a structured tripwire probe (a prompt that induces Bash must not produce a non-MCP `tool_use`).
- Tool rounds no longer publish resumable state, keeping placeholder tool results out of a resumed transcript.
- Resumed sessions drain and discard the CLI history replay behind a 15-second bound before sending the increment.
- MCP server shutdown is bounded to five seconds and no longer holds a generation open.
- Account probing is isolated in `sdk-compat` behind the session's private transport; the public `Query.accountInfo()` is unusable here (no `close()`, no billing credentials).
- Settings routes are loopback-only, require JSON for `/settings`, and cap request bodies at 1 MB.
- Resume increments now start after the state-bearing assistant, so the previous reply is no longer re-sent to the CLI.
- A CLI stream that ends without a `result` now fails with `STREAM_CLOSED` instead of ending silently; the code is retryable and part of the resume fallback set.

### Security

- The billing read keeps the `Bearer` token and uid inside the host; the browser receives only the aggregated balance projection.
- Browser auth mode clears both configured and inherited credential variables, so a host-level API key cannot silently authenticate a generation that is meant to use the CLI sign-in.
