# remote-mcp-configs

Validated Streamable HTTP MCP configuration examples for 8 clients, with a zero-dependency validator and a live MCP probe. Requires Node.js 20 or newer.

## Quick start

```bash
cd remote-mcp-configs

# Run the full contract suite and template validation
npm run check
node bin/mcp-matrix.mjs validate --all

# Inspect the client matrix
node bin/mcp-matrix.mjs matrix

# Validate one file
node bin/mcp-matrix.mjs validate --client gemini configs/gemini.settings.json

# Generate a config for another endpoint or token variable
node bin/mcp-matrix.mjs generate --client claude-code \
  --url https://mcp.example.com/mcp --token-env MCP_TOKEN
```

Exit codes: `0` success, `1` invalid config or failed probe, `2` usage or I/O error.

## Key matrix

The fields below are the ones clients actually read. Wrong keys are usually ignored silently instead of producing an error.

| Client | Wrapper key | HTTP URL key | Transport | Auth reference |
| --- | --- | --- | --- | --- |
| Cursor / Grok Build | `mcpServers` (or `mcp.servers` from CLI `--add-mcp`) | `url` | optional `type: "http"` | `${env:NAME}` |
| Claude Code | `mcpServers` | `url` | `type: "http"` (or `"streamable-http"`) | `${NAME}` / `${NAME:-default}` |
| Codex | `[mcp_servers.<name>]` | `url` | native Streamable HTTP | `bearer_token_env_var = "NAME"` |
| VS Code editor | `servers` (+ `inputs`) | `url` | `type: "http"` | `${input:id}` |
| VS Code portable | `mcpServers` | `url` | `type: "http"` | `${NAME}` |
| Windsurf / Devin | `mcpServers` | `serverUrl` (or `url`) | no `type` field | `${env:NAME}` |
| Cline | `mcpServers` | `url` | `type: "streamableHttp"` (or nested `transport`) | literal token / placeholder |
| OpenCode V2 | `mcp.servers` | `url` | `type: "remote"` | `{env:NAME}` with `oauth: false` |
| Gemini CLI | `mcpServers` | `httpUrl` (or `url` + `type: "http"`) | native Streamable HTTP | `$NAME` / `${NAME}` |

`serverUrl` is not universal: it is used by Windsurf/Devin, while Cursor and Claude Code expect `url`. `httpUrl` is the documented Gemini field; Gemini CLI 0.74.1 also writes `url` with `type: "http"`. Cline uses camelCase `streamableHttp`; Roo Code uses `streamable-http`.

## Generated template configs

The files in [`configs/`](configs) are generated from one source of truth in `src/clients.mjs` and point at `https://mcp.example.com/mcp` with placeholder credentials (`MCP_TOKEN` environment references or `<YOUR_MCP_TOKEN>`). Replace the URL and token with your own values. Never commit a real token.

Regenerate templates and README blocks after changing `src/clients.mjs` or `src/generate.mjs`:

```bash
node scripts/sync.mjs
node scripts/sync.mjs --check
npm run check
```

Cline's official MCP page documents literal header values, so its template uses the explicit placeholder `<YOUR_MCP_TOKEN>`. Keep `cline_mcp_settings.json` private after replacing it.

## Validator

`mcp-matrix validate` checks every supported client schema and reports machine-readable JSON with `--json`.

It catches:

- wrong URL fields (`url` vs `httpUrl` vs `serverUrl`);
- missing or wrong transport types (`http`, `streamableHttp`, `remote`, SSE);
- legacy V1 config shapes and fields such as `enabled` in OpenCode V2;
- duplicate JSON keys, including duplicate server names and header names that differ only by case;
- invalid headers, CR/LF injection, non-Latin-1/control characters, leading/trailing whitespace, case-insensitive duplicate header names (including across Codex `http_headers`/`env_http_headers`), and literal credentials;
- invalid `disabled` field types and VS Code `inputs` definitions;
- missing VS Code `inputs` entries and `${input:id}` references, including insecure/credential-bearing static input defaults;
- malformed JSON/JSONC/TOML (including conflicting TOML dotted/table definitions) and unsafe URLs (embedded credentials, non-HTTPS remote URLs, credential-looking query strings).

Client-documented URL templates such as `${env:NAME}`, `${input:id}`, `{env:NAME}`, `${NAME}`, and `$NAME` are accepted and marked with `urlHasPlaceholder: true` instead of being rejected as invalid URLs. Static parts of a template - including mixed unsupported placeholders, static Claude/VSCode fallback URLs, and static VS Code input defaults - are still checked for HTTPS, embedded credentials, and credential-looking query parameters.

## Live probe

Probe a running endpoint directly, or load a server from a config file. Config templates are resolved using the syntax of the client named in the config; environment placeholders are read from the process environment and are never re-expanded.

```bash
node bin/mcp-matrix.mjs probe --url https://mcp.example.com/mcp
node bin/mcp-matrix.mjs probe --url https://mcp.example.com/mcp \
  --header "Authorization: Bearer $MCP_TOKEN" --json
node bin/mcp-matrix.mjs probe --client codex --file configs/codex.config.toml
```

On Windows PowerShell, set the variable first:

```powershell
$env:MCP_TOKEN = 'replace-with-your-token'
node bin/mcp-matrix.mjs probe --client gemini --file configs/gemini.settings.json
```

The probe performs a real MCP handshake (`initialize` → `notifications/initialized` → `tools/list`), accepts JSON or SSE replies, follows pagination up to 20 pages / 1000 tools (`toolsList.truncated` marks partial results), and reports:

- `initialize` negotiation, server info, session header, and capabilities;
- `notifications/initialized` status;
- per-field `ToolAnnotations` counts as `true`, `false`, `missing`, and `invalid`;
- clear classifications for `auth_required`, `auth_rejected`, `cloudflare_challenge`, `accept_header_rejected`, `wrong_endpoint_or_transport`, `redirect_not_followed`, `rate_limited`, `server_error`, `timeout`, `network_error`, `response_too_large`, and `invalid_mcp_response`.

It sends `Accept: application/json, text/event-stream` on every POST and carries `MCP-Session-Id` and the negotiated `MCP-Protocol-Version` on follow-up requests. It rejects duplicate headers, refuses to let `--header` override the protocol headers it manages, validates negotiated protocol versions as printable ASCII before sending them as headers, caps each response body at 8 MiB, and does not follow redirects so credentials are never forwarded to another origin. Header values are never printed; server error bodies, JSON-RPC error messages, server-provided object keys, sent header/query values, and known sent secrets reflected in URL path segments are scrubbed before output. Human-readable output and server-derived probe strings escape control characters. Reported URLs omit query strings and set `urlHadQuery`.

## Client matrix and details

<!-- MATRIX:START -->
| Client | Config file & key | Streamable HTTP fields | Token reference | Status | Common trap |
| --- | --- | --- | --- | --- | --- |
| **Cursor / Grok Build** (`cursor`) | `mcp.json` → `mcpServers`; CLI 3.35.4 writes `settings.json` → `mcp.servers` | `<name>.url` + `headers` | `${env:NAME}` | Tested live (config, v3.35.4) | `serverUrl`/`httpUrl` are ignored; docs and `--add-mcp` use different stores |
| **Claude Code** (`claude-code`) | `.mcp.json` / `~/.claude.json` → `mcpServers` | `type: "http"` (or `"streamable-http"`) + `url` + `headers` | `${NAME}` / `${NAME:-default}` | Tested live (handshake, v2.1.353) | `url` without `type` is read as stdio and skipped; `--header` is variadic, put name and URL first |
| **Codex** (`codex`) | `config.toml` → `[mcp_servers.<name>]` | `url` + `bearer_token_env_var` or `http_headers` / `env_http_headers` | `bearer_token_env_var = "NAME"` | Tested live (config, v0.179.0) | `bearer_token_env_var` takes a variable name, not the token; `${...}` is not interpolated in `http_headers` |
| **VS Code** (`vscode`) | `.vscode/mcp.json` → `servers`; portable Copilot `.mcp.json` → `mcpServers` | `type: "http"` + `url` + `headers` | `${input:id}` with `inputs` (editor); `${NAME}` (portable) | Per official docs — PR welcome | Two separate schemas and variable syntaxes; `servers` and `mcpServers` do not mix |
| **Windsurf / Devin** (`windsurf`) | `mcp_config.json` → `mcpServers` | `<name>.serverUrl` (docs also accept `url`) + `headers` | `${env:NAME}` | Per official docs — PR welcome | `httpUrl` is ignored; Cortex-managed config moved to `~/.config/devin` / `%AppData%/devin` |
| **Cline** (`cline`) | `cline_mcp_settings.json` → `mcpServers` | `type: "streamableHttp"` + `url` + `headers`; CLI 3.0.77 also writes nested `transport` | literal header in docs; template uses `<YOUR_MCP_TOKEN>` | Tested live (config, v3.0.77) | Omitted `type` defaults to legacy SSE; docs are flat while CLI 3.0.77 writes nested `transport` |
| **OpenCode** (`opencode`) | `opencode.json(c)` → `mcp.servers` (V2) | `type: "remote"` + `url` + `headers` + `oauth: false` for static headers | `{env:NAME}` | Tested live (handshake, v2.6.4) | V1 `mcp.<name>` and `mcpServers` are ignored by V2; `enabled` is not a field, use `disabled` |
| **Gemini CLI** (`gemini`) | `settings.json` → `mcpServers` | `<name>.httpUrl` + `headers`; CLI 0.74.1 also accepts `url` + `type: "http"` | `$NAME` / `${NAME}` in header values (verified on 0.74.1) | Tested live (handshake, v0.74.1) | Bare `url` means legacy SSE; docs say `httpUrl` while CLI 0.74.1 writes `url` + `type: "http"`; avoid `_` in server names |
<!-- MATRIX:END -->

### Per-client details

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
- Config file(s): `opencode.json / opencode.jsonc (project)`, `global config via opencode mcp add --global`
- Template: [`configs/opencode.opencode.jsonc`](configs/opencode.opencode.jsonc)

### Gemini CLI (`gemini`)

- Status: **Tested live (handshake, v0.74.1)**
- Live check (2026-12-21): `gemini mcp add --transport http` wrote `url` + `type: "http"`; `gemini mcp list` showed `Connected` for both `httpUrl` and the CLI shape; `$VAR`/`${VAR}` header interpolation reached the mock server.
- Official docs: https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md
- Config file(s): `~/.gemini/settings.json`, `.gemini/settings.json`
- Template: [`configs/gemini.settings.json`](configs/gemini.settings.json)

<!-- CLIENTS:END -->

## Known client differences

See [`docs/BUGS.md`](docs/BUGS.md) for reproduced schema traps and failure modes, including wrong URL fields, missing transport types, Cline's nested `transport` shape, OpenCode V2 `mcp.servers`, VS Code's two schemas, Windows PowerShell quoting, Cloudflare Bot Fight Mode, and `ToolAnnotations` caveats.

## Test evidence

[`docs/TESTED.md`](docs/TESTED.md) records the client versions and commands actually run, plus the clients that are docs-only. `npm test` keeps the README status table in sync with `src/clients.mjs`.

## Contributing

PRs that add live-test evidence for docs-only clients or newer client versions are welcome. Keep status claims honest, use fake tokens, and run `node scripts/sync.mjs && npm run check` before opening a PR. Do not include real tokens or local profile paths in configs, docs, tests, or logs.

## License

MIT — see [`LICENSE`](LICENSE).

Not affiliated with or endorsed by Cursor, Anthropic, OpenAI, Microsoft, Cognition/Windsurf, Cline, OpenCode, or Google. Client names and trademarks belong to their respective owners.

Maintained by Seech — live ADR registry for coding agents over read-only MCP.
