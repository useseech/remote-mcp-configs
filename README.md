# remote-mcp-configs

Remote Streamable HTTP MCP configs for 8 clients, with a zero-dependency validator, a live MCP probe, and an honest tested-vs-docs status table.

Maintained by [Seech](https://useseech.com). The templates in [`configs/`](configs) use Seech's read-only MCP endpoint as a working example, but the validator and probe work with any Streamable HTTP MCP server.

## What is in this repo

- **Matrix** of the exact config shape each client expects: file location, wrapper key, URL field, transport type, header auth, and the trap that usually breaks copy-paste.
- **Templates** in [`configs/`](configs), generated from one source of truth and validated in CI.
- **Validator**: `mcp-matrix validate` catches wrong URL fields (`url` vs `httpUrl` vs `serverUrl`), missing transport types, legacy V1 shapes, duplicate JSON keys, bad headers, missing VS Code inputs, and invalid TOML.
- **Live probe**: `mcp-matrix probe` performs a real MCP `initialize` → `notifications/initialized` → `tools/list` over Streamable HTTP, accepts JSON or SSE replies, reports auth failures cleanly, detects Cloudflare challenge pages, and counts `ToolAnnotations` without dropping explicit `false` values.
- **Bug notes**: [`docs/BUGS.md`](docs/BUGS.md) documents the schema drifts and shell/proxy failures reproduced here.
- **Test log**: [`docs/TESTED.md`](docs/TESTED.md) records exactly which clients were run on this machine and which are docs-only.

## Status honesty

We do **not** claim all 8 clients were manually tested. The status column separates two categories (live mode is shown in parentheses):

- **Tested live (handshake, vX)** — we ran the client's own CLI on 2026-12-21, the client reported the server as connected, and a local Streamable HTTP MCP server received `initialize`, `notifications/initialized`, `tools/list`, and the configured auth header.
- **Tested live (config, vX)** — we ran the client's own CLI on 2026-12-21 to write or read the config file. The protocol handshake was **not** exercised.
- **Per official docs — PR welcome** — the schema was checked against the linked official documentation only. It was not run in our environment.

If you run a docs-only client, please open a PR with the client version, OS/shell, exact command, observed output, and update [`src/clients.mjs`](src/clients.mjs) plus [`docs/TESTED.md`](docs/TESTED.md). `npm test` checks that the README table stays in sync with that data.

## Matrix

<!-- MATRIX:START -->
| Client | Config file & key | Streamable HTTP fields | Token reference | Status | Common trap |
| --- | --- | --- | --- | --- | --- |
| **Cursor / Grok Build** (`cursor`) | `mcp.json` → `mcpServers`; CLI 3.35.4 writes `settings.json` → `mcp.servers` | `<name>.url` + `headers` | `${env:NAME}` | Tested live (config, v3.35.4) | `serverUrl`/`httpUrl` are ignored; docs and `--add-mcp` use different stores |
| **Claude Code** (`claude-code`) | `.mcp.json` / `~/.claude.json` → `mcpServers` | `type: "http"` (or `"streamable-http"`) + `url` + `headers` | `${NAME}` / `${NAME:-default}` | Tested live (handshake, v2.1.353) | `url` without `type` is read as stdio and skipped; `--header` is variadic, put name and URL first |
| **Codex** (`codex`) | `config.toml` → `[mcp_servers.<name>]` | `url` + `bearer_token_env_var` or `http_headers` / `env_http_headers` | `bearer_token_env_var = "NAME"` | Tested live (config, v0.179.0) | `bearer_token_env_var` takes a variable name, not the token; `${...}` is not interpolated in `http_headers` |
| **VS Code** (`vscode`) | `.vscode/mcp.json` → `servers`; portable Copilot `.mcp.json` → `mcpServers` | `type: "http"` + `url` + `headers` | `${input:id}` with `inputs` (editor); `${NAME}` (portable) | Per official docs — PR welcome | Two separate schemas and variable syntaxes; `servers` and `mcpServers` do not mix |
| **Windsurf / Devin** (`windsurf`) | `mcp_config.json` → `mcpServers` | `<name>.serverUrl` (docs also accept `url`) + `headers` | `${env:NAME}` | Per official docs — PR welcome | `httpUrl` is ignored; Cortex-managed config moved to `~/.config/devin` / `%AppData%/devin` |
| **Cline** (`cline`) | `cline_mcp_settings.json` → `mcpServers` | `type: "streamableHttp"` + `url` + `headers`; CLI 3.0.77 also writes nested `transport` | literal header in docs; template uses `<YOUR_SEECH_MCP_TOKEN>` | Tested live (config, v3.0.77) | Omitted `type` defaults to legacy SSE; docs are flat while CLI 3.0.77 writes nested `transport` |
| **OpenCode** (`opencode`) | `opencode.json(c)` → `mcp.servers` (V2) | `type: "remote"` + `url` + `headers` + `oauth: false` for static headers | `{env:NAME}` | Tested live (handshake, v2.6.4) | V1 `mcp.<name>` and `mcpServers` are ignored by V2; `enabled` is not a field, use `disabled` |
| **Gemini CLI** (`gemini`) | `settings.json` → `mcpServers` | `<name>.httpUrl` + `headers`; CLI 0.74.1 also accepts `url` + `type: "http"` | `$NAME` / `${NAME}` in header values (verified on 0.74.1) | Tested live (handshake, v0.74.1) | Bare `url` means legacy SSE; docs say `httpUrl` while CLI 0.74.1 writes `url` + `type: "http"`; avoid `_` in server names |
<!-- MATRIX:END -->

## Quick start

Node.js 20 or newer is required. There are no runtime dependencies.

```bash
git clone https://github.com/useseech/remote-mcp-configs.git
cd remote-mcp-configs

node bin/mcp-matrix.mjs matrix
node bin/mcp-matrix.mjs validate --all
node bin/mcp-matrix.mjs validate --client gemini configs/gemini.settings.json
node bin/mcp-matrix.mjs generate --client claude-code --url https://useseech.com/mcp --token-env SEECH_MCP_TOKEN
npm test
```

On Windows PowerShell, set the token for a template config like this (never commit it):

```powershell
$env:SEECH_MCP_TOKEN = 'replace-with-your-token'
node bin/mcp-matrix.mjs probe --client gemini --file configs/gemini.settings.json
```

On Bash/Zsh:

```bash
export SEECH_MCP_TOKEN='replace-with-your-token'
node bin/mcp-matrix.mjs probe --client opencode --file configs/opencode.opencode.jsonc
```

`validate --all` validates every shipped template. `validate <file>` auto-detects the client from the file name/content when possible; pass `--client <id>` when a file name is ambiguous such as `.mcp.json`.

Exit codes: `0` success, `1` invalid config or failed probe, `2` usage or I/O error.

## Template configs

The generated files in [`configs/`](configs) all point at `https://useseech.com/mcp` and use the `SEECH_MCP_TOKEN` placeholder or env reference. Regenerate them and the README blocks after changing `src/clients.mjs` or `src/generate.mjs`:

```bash
node scripts/sync.mjs
node scripts/sync.mjs --check
```

Cline's official MCP page shows literal header values, so its template uses the explicit placeholder `<YOUR_SEECH_MCP_TOKEN>` instead of claiming an env syntax that is not documented there. Keep `cline_mcp_settings.json` private after replacing it.

## Client details

<!-- CLIENTS:START -->
### Cursor / Grok Build (`cursor`)

- Status: **Tested live (config, v3.35.4)**
- Live check (2026-12-21): `cursor --add-mcp` in an isolated `--user-data-dir` wrote `mcp.servers.probe` to `User/settings.json`; IDE handshake was not run.
- Official docs: https://cursor.com/docs/context/mcp
- Config file(s): `~/.cursor/mcp.json`, `.cursor/mcp.json`, `User/settings.json (mcp.servers from --add-mcp 3.35.4)`
- Template: [`configs/cursor.mcp.json`](configs/cursor.mcp.json)

### Claude Code (`claude-code`)

- Status: **Tested live (handshake, v2.1.353)**
- Live check (2026-12-21): `claude mcp add --transport http` wrote `type: "http"`; `claude mcp list` showed `✔ Connected`; the mock server received `initialize`, `notifications/initialized`, `tools/list` and the Authorization header.
- Official docs: https://code.claude.com/docs/en/mcp
- Config file(s): `.mcp.json (project)`, `~/.claude.json (user/local)`
- Template: [`configs/claude-code.mcp.json`](configs/claude-code.mcp.json)

### Codex (`codex`)

- Status: **Tested live (config, v0.179.0)**
- Live check (2026-12-21): `codex mcp add` wrote `[mcp_servers.probe]` with `url` and `bearer_token_env_var`; `codex mcp list` and `codex mcp get` read it back; protocol handshake was not run.
- Official docs: https://developers.openai.com/codex/mcp/
- Config file(s): `~/.codex/config.toml`, `.codex/config.toml`
- Template: [`configs/codex.config.toml`](configs/codex.config.toml)

### VS Code (`vscode`)

- Status: **Per official docs — PR welcome**
- Live check: not run in this repository's environment. PRs with version, OS, and output are welcome.
- Official docs: https://code.visualstudio.com/docs/agents/reference/mcp-configuration
- Config file(s): `.vscode/mcp.json (servers, editor)`, `.mcp.json / ~/.copilot/mcp-config.json (mcpServers, portable Copilot)`
- Template: [`configs/vscode.mcp.json`](configs/vscode.mcp.json)

### Windsurf / Devin (`windsurf`)

- Status: **Per official docs — PR welcome**
- Live check: not run in this repository's environment. PRs with version, OS, and output are welcome.
- Official docs: https://docs.windsurf.com/plugins/cascade/mcp
- Config file(s): `~/.config/devin/mcp_config.json`, `%AppData%/devin/mcp_config.json`, `~/.codeium/windsurf/mcp_config.json (editor discovery)`
- Template: [`configs/windsurf.mcp_config.json`](configs/windsurf.mcp_config.json)

### Cline (`cline`)

- Status: **Tested live (config, v3.0.77)**
- Live check (2026-12-21): `cline mcp add --transport http --yes` wrote nested `transport`; `cline config mcp --json` recognized both the nested CLI shape and the flat docs shape; protocol handshake was not run.
- Official docs: https://docs.cline.bot/mcp/connecting-to-a-remote-server
- Config file(s): `~/.cline/data/settings/cline_mcp_settings.json`, `$CLINE_MCP_SETTINGS_PATH`
- Template: [`configs/cline.cline_mcp_settings.json`](configs/cline.cline_mcp_settings.json)

### OpenCode (`opencode`)

- Status: **Tested live (handshake, v2.6.4)**
- Live check (2026-12-21): `opencode mcp add` wrote V2 `mcp.servers`; `opencode mcp list` printed `✓ probe  connected`; the mock server received `initialize`, `notifications/initialized`, `tools/list` and the Authorization header.
- Official docs: https://opencode.ai/docs/mcp-servers/
- Config file(s): `opencode.json / opencode.jsonc (project)`, `global config via `opencode mcp add --global``
- Template: [`configs/opencode.opencode.jsonc`](configs/opencode.opencode.jsonc)

### Gemini CLI (`gemini`)

- Status: **Tested live (handshake, v0.74.1)**
- Live check (2026-12-21): `gemini mcp add --transport http` wrote `url` + `type: "http"`; `gemini mcp list` showed `Connected` for both `httpUrl` and the CLI shape; `$VAR`/`${VAR}` header interpolation reached the mock server.
- Official docs: https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md
- Config file(s): `~/.gemini/settings.json`, `.gemini/settings.json`
- Template: [`configs/gemini.settings.json`](configs/gemini.settings.json)

<!-- CLIENTS:END -->

## Live probe

Probe a running endpoint directly:

```bash
node bin/mcp-matrix.mjs probe --url https://useseech.com/mcp
node bin/mcp-matrix.mjs probe --url https://useseech.com/mcp \
  --header "Authorization: Bearer $SEECH_MCP_TOKEN" --json
```

Or probe from a config file (env placeholders are resolved from the process environment):

```bash
node bin/mcp-matrix.mjs probe --client codex --file configs/codex.config.toml
```

The probe sends `Accept: application/json, text/event-stream` on every POST, carries `MCP-Session-Id` and the negotiated `MCP-Protocol-Version` on follow-up requests, and prints no header values or tokens.

What it reports:

- `initialize` negotiation, server info, session header, and capabilities;
- `notifications/initialized` status;
- `tools/list` (with pagination) and per-field `ToolAnnotations` counts: `true`, `false`, `missing`, `invalid`;
- clear classifications for `auth_required`, `auth_rejected`, `cloudflare_challenge`, `accept_header_rejected`, `wrong_endpoint_or_transport`, `rate_limited`, `server_error`, `timeout`, `network_error`, and `invalid_mcp_response`.

Example against the Seech endpoint without a token (raw run on 2026-12-21; exit code 1):

```text
FAIL https://useseech.com/mcp
  error [auth_required] at initialize: HTTP 401: authentication required (bearer token required)
  httpStatus: 401
  www-authenticate: Bearer realm="Seech MCP"
  hint: Pass the token with --header "Authorization: Bearer ..." or probe from a config with the env variable set.
  cloudflare: detected=true challenge=false
```

A `401` here is the expected auth gate, not a broken config. A Cloudflare HTML challenge page is different: it is classified as `cloudflare_challenge` with a hint to fix Bot Fight Mode or WAF rules.

## Real bugs and gotchas

Full evidence and sources are in [`docs/BUGS.md`](docs/BUGS.md). The short version:

1. **URL field names are not portable.** Gemini CLI's Streamable HTTP field is `httpUrl` (docs) and bare `url` means legacy SSE; Windsurf/Devin examples use `serverUrl`; other clients use `url`. A silent wrong key usually means the server simply never appears.
2. **Claude Code needs `"type": "http"`.** A `url` entry without `type` is read as stdio and skipped. `--header` is variadic, so name and URL must come before `--header` on the CLI.
3. **Cline defaults missing `type` to legacy SSE.** Set `"type": "streamableHttp"` (camelCase). The 3.0.77 CLI writes nested `transport` while official docs show flat entries; both are accepted by the CLI, and the validator accepts both.
4. **OpenCode V2 is `mcp.servers`.** V1 `mcp.<name>`, `mcpServers`, and `enabled` are ignored. Use `"type": "remote"` and `"oauth": false` when authenticating with static headers.
5. **VS Code has two schemas.** Editor-managed `.vscode/mcp.json` uses `servers` with `${input:id}` and top-level `inputs`; portable Copilot `.mcp.json` uses `mcpServers` with `${NAME}`.
6. **Gemini CLI docs and CLI differ.** Docs show `httpUrl`; CLI 0.74.1 `mcp add --transport http` writes `url` + `type: "http"`. Both were accepted by the tested CLI. Avoid `_` in Gemini server names.
7. **Cursor docs and `--add-mcp` differ in 3.35.4.** The docs describe `.cursor/mcp.json` with `mcpServers`, while `cursor --add-mcp` wrote `mcp.servers` into `User/settings.json` in an isolated profile. The validator accepts both; the template uses the documented `mcpServers` form.
8. **Windows PowerShell 5.1 strips double quotes from single-quoted JSON arguments** before passing them to native executables. `cursor --add-mcp '{"name":"..."}'`, `code --add-mcp`, and `claude mcp add-json` can receive broken JSON. Use PowerShell 7, escape the quotes with `\"`, or use the client's own flags. Windows PowerShell 5.1 also aliases `curl` to `Invoke-WebRequest`; use `curl.exe` or `Invoke-RestMethod`.
9. **Cloudflare Bot Fight Mode challenges non-browser MCP clients.** Cloudflare's docs state Bot Fight Mode protects the whole domain, cannot be skipped with WAF custom rules, and may challenge API/mobile traffic. Disable it for an MCP hostname or use Super Bot Fight Mode with a skip rule for `/mcp` and `/.well-known/oauth-*`.
10. **`ToolAnnotations` are hints, not permissions.** The probe counts explicit `false` values separately from missing fields because serializers with `omitempty` can drop `false`. Codex's `writes` approval mode relies on the server's `readOnlyHint` claim, and upstream issue [openai/codex#68412](https://github.com/openai/codex/issues/68412) reports self-asserted `readOnlyHint: true` bypassing approval under some policies. Do not use annotations as a security boundary; use server allowlists/denylists and approval modes.

## Example: Seech remote MCP

Seech is the maintainer of this repository and runs a read-only team decision registry over remote MCP at `https://useseech.com/mcp`. That endpoint is used as the template example:

```bash
export SEECH_MCP_TOKEN='...'
node bin/mcp-matrix.mjs generate --client codex --url https://useseech.com/mcp --token-env SEECH_MCP_TOKEN
node bin/mcp-matrix.mjs probe --client claude-code --file configs/claude-code.mcp.json
```

Nothing in the validator or probe is Seech-specific: pass any `https://` Streamable HTTP endpoint to `generate` or `probe`. See [useseech.com](https://useseech.com) for the product itself.

## Sources

Official configuration docs checked on 2026-12-21:

- Cursor / Grok Build MCP: <https://cursor.com/docs/context/mcp>
- Claude Code MCP: <https://code.claude.com/docs/en/mcp>
- OpenAI Codex MCP: <https://developers.openai.com/codex/mcp/>
- VS Code MCP configuration reference: <https://code.visualstudio.com/docs/agents/reference/mcp-configuration>
- Windsurf / Devin Cascade MCP: <https://docs.windsurf.com/plugins/cascade/mcp>
- Cline remote MCP: <https://docs.cline.bot/mcp/connecting-to-a-remote-server>
- OpenCode MCP servers: <https://opencode.ai/docs/mcp-servers/>
- Gemini CLI MCP servers: <https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md>

Protocol and infrastructure:

- MCP Streamable HTTP transport: <https://modelcontextprotocol.io/specification/2025-11-25/basic/transports>
- Cloudflare Bot Fight Mode: <https://developers.cloudflare.com/bots/get-started/bot-fight-mode/>
- Codex `ToolAnnotations` approval issue: <https://github.com/openai/codex/issues/68412>

## Contributing

PRs that add live-test evidence for VS Code, Windsurf/Devin, or newer versions of the live-tested clients are welcome. Keep the status honest: update `live` in `src/clients.mjs`, add the raw-safe transcript to `docs/TESTED.md`, run `node scripts/sync.mjs`, then `npm run check`. Do not include real tokens in configs, docs, or logs.

## License

MIT — see [`LICENSE`](LICENSE).

Not affiliated with or endorsed by Cursor, Anthropic, OpenAI, Microsoft, Cognition/Windsurf, Cline, OpenCode, or Google. Client names and trademarks belong to their respective owners.
