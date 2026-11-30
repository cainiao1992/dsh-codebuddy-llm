# dsh-codebuddy-llm

CodeBuddy CLI models as a DeepSeek Harness LLM provider, driven through the
official [`@tencent-ai/agent-sdk`](https://www.npmjs.com/package/@tencent-ai/agent-sdk).

Every harness generation drives one official SDK `query()` against the CLI
payload bundled with the SDK. Harness tools reach the model through an
in-process SDK MCP server (raw JSON Schema, no Zod round-trip), conversations
resume through CLI session IDs with fingerprint-guarded increments, and each
model's context window, reasoning tiers and default effort are read from the
model's own catalogue entry — nothing is configured provider-wide.

## Highlights

- **Per-model metadata** — context window (`maxInputTokens`), supported
  reasoning efforts and their default come from the CLI catalogue itself;
  unknown values stay undeclared instead of being guessed.
- **Session resume** — plain-text rounds publish a resumable state on the
  assistant message; a natural continuation resumes the CLI session and falls
  back to a stateless full replay exactly once when the session went stale.
- **Configurable-provider directory** — the bundle registers a card in
  Settings → Models, so `codebuddy` models are selectable in the model picker
  and discoverable while adding a provider.
- **Settings page** (aligned with the sibling bundle
  [`dsh-subagent-codebuddy-code`](https://github.com/cainiao1992/dsh-subagent-codebuddy-code)):
  account panel with credit balance (initialize-handshake probe, zero model
  calls), login-method switch (environment variables / browser sign-in with
  automatic browser open), CLI environment variables, and a live model
  catalogue.

## Install

From the DeepSeek Harness plugin manager, install straight from GitHub:

```
github:cainiao1992/dsh-codebuddy-llm#<commit-sha>
```

Git installs fetch **source**, not build artifacts: pnpm runs the package's
`prepare` script (tsdown) after checkout. pnpm ≥ 10 refuses build scripts by
default, so the first install asks you to allow this package in the profile's
`pnpm-workspace.yaml`:

```yaml
allowBuilds:
  dsh-codebuddy-llm: true
```

Locking the install to a commit is recommended — you are letting this
package's build run on your machine.

## Configuration

Everything lives in one `config` row (Settings page or `cordis.yml`):

| Field | Default | Meaning |
|---|---|---|
| `env` | `{}` | Environment variables for the CLI child process (`CODEBUDDY_API_KEY`, `CODEBUDDY_INTERNET_ENVIRONMENT`, …) |
| `authMethod` | `env` | `env` passes the stored variables through; `browser` blanks the credential variables so the CLI uses the token cached by its interactive sign-in |
| `catalogTtlMs` *(host constant)* | `300000` | Model-catalog cache lifetime (implementation detail, not a setting) |

There is deliberately no CLI-path setting (the payload ships with the SDK) and
no context-window setting (the window belongs to the selected model).

Credentials come from the CLI's own sign-in unless `CODEBUDDY_API_KEY` or
`CODEBUDDY_AUTH_TOKEN` is set in `config.env`.

## Privacy note

Generations persist CLI transcripts under `~/.codebuddy/projects/` (the same
as interactive CLI use) so sessions can resume across processes.

## Development

```sh
npm test          # node:test suites + client.js render smoke (executes the page tree)
npm run typecheck # tsc --noEmit
npm run build     # tsdown -> lib/
npm run verify-sdk
```

Behavior spec: [`docs/SPEC.md`](docs/SPEC.md). Sibling bundle:
[`dsh-subagent-codebuddy-code`](https://github.com/cainiao1992/dsh-subagent-codebuddy-code).

## License

MIT
