# dsh-codebuddy-llm

CodeBuddy CLI models as a DeepSeek Harness LLM provider, driven through the
official [`@tencent-ai/agent-sdk`](https://www.npmjs.com/package/@tencent-ai/agent-sdk).

Every harness generation runs one Agent SDK V2 session — created or resumed —
against the CLI payload bundled with the SDK. Harness tools reach the model
through an in-process SDK MCP server with raw JSON Schema, plain-text rounds
publish a fingerprint-guarded resume state, and each model's context window and
reasoning tiers come from the CLI's own catalogue.

## What you get

- **Per-model metadata** — context window (`maxInputTokens`), supported
  reasoning efforts and the default effort come from the CLI catalogue; unknown
  values stay undeclared instead of being guessed.
- **Hybrid resume** — a plain-text round publishes a resumable state on the
  assistant message; a natural continuation resumes the CLI session and falls
  back to a stateless full replay exactly once when the session went stale.
  Tool rounds, aborted rounds and auxiliary requests always run stateless.
- **Configurable provider directory** — the bundle registers a card in
  Settings → Models, so `codebuddy` models are selectable in the model picker
  and discoverable while adding a provider.
- **Settings page** — account panel with credit balance (initialize-handshake
  probe, zero model calls), login-method switch (environment variables or
  browser sign-in), CLI environment variables, and a live model catalogue.
  Credential wording and region metadata are served by the host, not duplicated
  in the page.

## Install

### From a local checkout

```sh
npm ci
npm run build
dsh plugin --profile <name> add .
```

`add .` anchors the relative path to the current directory, so run it from the
package root. The package is a DSH bundle: `cordis.patch.yml` inserts the
`codebuddy-llm` entry, which is what makes the `codebuddy` provider route
available after install. Bundle membership changes take effect after the
profile restarts.

### From GitHub

```
github:cainiao1992/dsh-codebuddy-llm#<commit-sha>
```

Git installs fetch source, not build artifacts; the package's `prepare` script
builds `lib/` after checkout. pnpm ≥ 10 refuses dependency build scripts by
default, so the first install asks you to allow this package in the profile's
`pnpm-workspace.yaml`:

```yaml
allowBuilds:
  dsh-codebuddy-llm: true
```

Allowing the build lets this package execute code on your machine outside the
agent sandbox. Pin the install to a commit, and only allow sources you trust.
Tarball and local-checkout installs do not need this authorization.

Remove with `dsh plugin --profile <name> remove dsh-codebuddy-llm`.

## Credentials

Credentials come from the CodeBuddy CLI's own sign-in unless `config.env`
supplies them. One `config` row holds two fields:

| Field | Default | Meaning |
|---|---|---|
| `env` | `{}` | Extra environment variables for the CLI child (`CODEBUDDY_API_KEY`, `CODEBUDDY_AUTH_TOKEN`, `CODEBUDDY_INTERNET_ENVIRONMENT`, `CODEBUDDY_BASE_URL`, `CODEBUDDY_CUSTOM_HEADERS`, …) |
| `authMethod` | `env` | `env` passes the stored variables through; `browser` blanks `CODEBUDDY_API_KEY` and `CODEBUDDY_AUTH_TOKEN` (in the config and in the host process environment) so the CLI uses the token cached by its interactive sign-in |

`CODEBUDDY_INTERNET_ENVIRONMENT` selects the deployment: unset for overseas,
`internal` for China, `ioa` for the Tencent intranet, `cloudhosted` for a
Tencent-operated enterprise instance, `selfhosted` for a customer-run service
(the last two also need `CODEBUDDY_BASE_URL`).

The Settings page's **browser sign-in** starts the CLI's interactive login and
opens the auth URL on the host machine; the token is stored by the CLI in the
system keyring and never returned to the page. Switch `authMethod` to `browser`
after signing in — the login flow itself always uses the browser environment,
but generations follow the saved `authMethod`.

There is deliberately no CLI-path setting (the payload ships with the SDK) and
no context-window setting (the window belongs to the selected model).

## Privacy

- `persistSession: true` makes the CLI write transcripts under
  `~/.codebuddy/projects/`, the same as interactive CLI use. This is what makes
  resume across generations possible.
- The credit-balance read sends the CLI handshake's `Bearer` token and uid to
  the CodeBuddy billing endpoint from the host process. The browser only
  receives aggregated numbers and never the token.
- Generation traffic goes through Agent SDK → CLI; this plugin never builds
  model HTTP requests itself.
- Settings routes accept loopback requests only. Credentials stored in
  `config.env` live in the plugin's profile row and are masked in the page.

## Verification

```sh
npm run typecheck
npm test                  # tsc + syntax check of client.js + node:test suites
npm run verify-sdk        # static SDK assumptions and CLI payload check
npm run build             # tsdown -> lib/
```

`npm run verify-sdk -- --live` adds real CLI probes for the V2 session surface,
the built-in tool tripwire, the account handshake and replay-once semantics.
It needs a signed-in CLI and consumes quota; CI does not run it.

## Known limitations

- **Text only** — images and files are projected to placeholder text by the
  harness; the adapter never receives native image or file bytes.
- **CLI built-in tools are disabled** — only harness tools are advertised, and
  they are executed by the DeepSeek Harness host, not by the CLI. The MCP
  handler returns a placeholder result, and a tool round always ends the
  generation. If the CLI ever emits a structured built-in `tool_use`, the
  generation fails with `INVALID_CONFIG` instead of executing it.
- **Resume is narrow** — only plain-text rounds publish a resumable state.
  Tool rounds, aborted rounds, auxiliary requests, edits, forks, model changes
  and effort changes all restart statelessly.
- **Catalogue caching** — the model list is cached for 300 seconds. The
  Settings page's reload reads that cache; it does not bypass the TTL.
- **Account probe depends on a private SDK member** — the initialize handshake
  uses `session.transport()` because `Query.accountInfo()` has no public
  `close()` and omits the uid/token pair. An SDK upgrade can break the account
  panel without affecting generation.
- **Balance is best-effort** — the billing endpoint is undocumented and
  China-region only; failures show `unavailable` and never hide the account.
- **Unpinned CLI payload** — the CLI version bundled with the SDK is not
  asserted. See `docs/compatibility.md` before upgrading the SDK.

## Documentation

- [Behavior spec](docs/SPEC.md)
- [Architecture decisions](docs/decisions/)
- [Compatibility and verified boundaries](docs/compatibility.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Changelog](CHANGELOG.md)

## License

MIT
