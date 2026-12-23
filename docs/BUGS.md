# Remote MCP config bugs and traps

Checked on 2026-12-21. Each section says whether it was reproduced locally, taken from official docs, or reported upstream.

## 1. URL field names are not portable

Every client calls the endpoint field something slightly different, and wrong keys are usually ignored instead of rejected.

| Client | Valid Streamable HTTP field | What happens with the wrong key |
| --- | --- | --- |
| Cursor / Grok Build | `mcpServers.<name>.url` (also `mcp.servers.<name>.url` in settings.json from CLI 3.35.4) | `serverUrl`/`httpUrl` ignored |
| Claude Code | `mcpServers.<name>.url` + required `type: "http"` (alias `"streamable-http"`) | `url` without `type` is read as stdio and skipped |
| Codex | `[mcp_servers.<name>] url = "..."` | wrong key in TOML table |
| VS Code | `servers.<name>.url` (editor) or `mcpServers.<name>.url` (portable Copilot) + `type: "http"` | wrong key or wrapper ignored |
| Windsurf / Devin | `mcpServers.<name>.serverUrl` (docs also accept `url`) | `httpUrl` ignored |
| Cline | flat `mcpServers.<name>.url` + `type: "streamableHttp"` (CLI 3.0.77 also writes nested `transport`) | omitted `type` defaults to legacy SSE |
| OpenCode | `mcp.servers.<name>.url` + `type: "remote"` | V1 `mcp.<name>` or `mcpServers` ignored |
| Gemini CLI | `mcpServers.<name>.httpUrl` (docs); CLI 0.74.1 also accepts `url` + `type: "http"` | bare `url` means legacy SSE |

Reproduced by validator tests in `tests/validate.test.mjs` (`wrong_url_key`, `missing_type`, `gemini_url_is_sse`, `legacy_v1_shape`).

Sources: official docs linked in README. Gemini docs explicitly map `httpUrl` to Streamable HTTP and `url` to SSE in `docs/tools/mcp-server.md`.

## 2. Claude Code: `url` without `type`, and variadic `--header`

Official docs: “A JSON entry that has a `url` but no `type` is a configuration error, because Claude Code reads an entry with no `type` as a stdio server. Claude Code skips that server and reports ... add `"type": "http"`.”

Live reproduction with Claude Code 2.1.353 on Windows (isolated `USERPROFILE`, local mock MCP server):

```text
$ claude mcp add --transport http --scope user --header "Authorization: Bearer x" probe http://127.0.0.1:34567/mcp
EXIT_CODE=1
error: missing required argument 'name'
```

`--header` is variadic (`-H, --header <header...>`). Putting it before the name/URL consumes the positional arguments. Correct order:

```text
$ claude mcp add --transport http --scope user probe http://127.0.0.1:34567/mcp --header "Authorization: Bearer live-test-token"
Added HTTP MCP server probe with URL: http://127.0.0.1:34567/mcp to user config
Headers: {
  "Authorization": "[REDACTED]"
}
File modified: ...\claude-live\.claude.json
```

`claude mcp list` then printed `probe: http://127.0.0.1:34567/mcp (HTTP) - ✔ Connected`, and the mock server received `initialize`, `notifications/initialized`, `tools/list` and the Authorization header. The validator flags missing `type` and the templates put the name and URL before `--header`.

## 3. Gemini CLI: docs say `httpUrl`, CLI 0.74.1 writes `url` + `type: "http"`

Official docs list `httpUrl` as the HTTP streaming field and `url` as the SSE field.

Live reproduction with Gemini CLI 0.74.1:

```text
$ gemini mcp add --transport http --scope user --header "Authorization: Bearer live-test-token" probe2 http://127.0.0.1:34567/mcp
MCP server "probe2" added to user settings. (http)
```

The resulting `~/.gemini/settings.json` entry was:

```json
"probe2": {
  "url": "http://127.0.0.1:34567/mcp",
  "type": "http",
  "headers": { "Authorization": "Bearer live-test-token" }
}
```

With `GEMINI_CLI_TRUST_WORKSPACE=true`, `gemini mcp list` showed `Connected` for both the documented `httpUrl` form and the CLI-written `url` + `type: "http"` form, and the mock server observed `initialize`, `notifications/initialized`, `tools/list` (and `ping`) with the Authorization header. Without the trust variable, user-level servers were listed as `Disabled` because the isolated folder was untrusted.

Validator rule: accept `httpUrl`, accept `url` + `type: "http"`, and reject bare `url` as `gemini_url_is_sse`. Generator emits the documented `httpUrl` form.

Also from official docs: do not use underscores in Gemini MCP server names because the policy parser splits fully qualified names (`mcp_server_tool`) on the first underscore after `mcp_`. The validator warns (`underscore_server_name`).

## 4. Cline: `type` defaults to legacy SSE; docs and CLI 3.0.77 use different JSON shapes

Official docs: “Omitting it defaults to the legacy `sse` transport for backward compatibility, so set `"type": "streamableHttp"` explicitly.”

Live reproduction with Cline CLI 3.0.77:

```text
$ cline mcp add probe http://127.0.0.1:34567/mcp --transport http --header "Authorization: Bearer live-test-token" --yes --json
{"name":"probe","status":"installed","transport":{"type":"streamableHttp","url":"http://127.0.0.1:34567/mcp","headers":{"Authorization":"Bearer live-test-token"}},"warnings":[]}
```

The file written by the CLI used a nested object, not the flat docs example:

```json
{
  "mcpServers": {
    "probe": {
      "transport": {
        "type": "streamableHttp",
        "url": "http://127.0.0.1:34567/mcp",
        "headers": { "Authorization": "Bearer live-test-token" }
      }
    }
  }
}
```

`cline config mcp --json` recognized both this nested shape and the flat `{ "type": "streamableHttp", "url": ..., "headers": ... }` shape from the docs:

```text
[{"name":"probe","transportType":"streamableHttp","disabled":false,"path":"...\\cline_mcp_settings.json"}]
```

The validator accepts both shapes, flags missing `type`, and rejects `"streamable-http"` (Roo Code spelling) or `"http"` for flat Cline entries. The template uses the documented flat shape. Protocol handshake was not run for Cline CLI.

## 5. OpenCode V2: `mcp.servers`, `type: "remote"`, `oauth: false`

Official OpenCode V2 docs: server names go under `mcp.servers`; “V2 does not place server names directly under `mcp`.” Remote entries use `type: "remote"`, `url`, `headers`, and `oauth: false` when the server exclusively uses API key/static header auth. “Use `disabled`, not an `enabled` field.”

Live reproduction with OpenCode 2.6.4:

```text
$ opencode mcp add probe --url http://127.0.0.1:34567/mcp --header 'Authorization=Bearer live-test-token'
MCP server "probe" added to ...\opencode.json
$ opencode mcp list
✓ probe  connected
```

The mock server observed `server/discover` (protocol probe), `initialize`, `notifications/initialized`, `tools/list`, and the Authorization header. Note that `opencode --standalone mcp list` printed `No MCP servers configured` in this isolated project in our run, while `opencode mcp list` used the project config and connected; if you see no servers, check the command/service mode and the config file location.

Validator errors: `wrong_top_level_key` for `mcpServers`, `legacy_v1_shape` for `mcp.<name>`, and `legacy_enabled_key` for `enabled`. It warns `oauth_not_disabled` when headers are set without `oauth: false`.

## 6. VS Code: two schemas and two variable syntaxes

Official VS Code docs distinguish:

- **Editor-managed `.vscode/mcp.json`** (deprecated Local harness compatibility): top-level `servers`, `type: "http"`, `url`, `headers`, and top-level `inputs` with `${input:id}` references. `envFile`, `dev`, `sandboxEnabled`, `sandbox` are editor-only fields.
- **Portable Copilot config** in workspace-root `.mcp.json` or `~/.copilot/mcp-config.json` (or `$COPILOT_HOME/mcp-config.json`): top-level `mcpServers`, `type: "http"`, `url`, `headers`, and `${NAME}` / `${NAME:-default}` environment references. `inputs`, `${input:...}`, `envFile`, `dev`, and `sandboxEnabled` are not supported there.

Mixing `servers` and `mcpServers`, or using `${input:id}` in the portable file, fails silently or gets rejected. The validator detects both formats, rejects ambiguous files, checks that referenced input ids exist, and warns about mismatched variable syntax. Not live-tested in this environment (`code` was not installed).

## 7. Cursor / Grok Build: docs vs `--add-mcp` in 3.35.4

Official docs show `.cursor/mcp.json` / `~/.cursor/mcp.json` with top-level `mcpServers` and entries `{ "url": ..., "headers": ... }`. The Terminal UI uses `config.toml` `[mcp_servers]` and `grok mcp add`.

Live reproduction with Cursor 3.35.4 (CLI prints `Cursor 3.35.4` / `Usage: grok-build`, run with an isolated `--user-data-dir`):

```text
$ Cursor.exe cli.js --user-data-dir <tmp> --add-mcp '{"name":"probe","type":"http","url":"http://127.0.0.1:34567/mcp","headers":{"Authorization":"Bearer live-test-token"}}'
Added MCP servers: probe
```

It wrote `user-data/User/settings.json`:

```json
{
  "mcp": {
    "servers": {
      "probe": {
        "type": "http",
        "url": "http://127.0.0.1:34567/mcp",
        "headers": { "Authorization": "Bearer live-test-token" }
      }
    }
  }
}
```

So in this version the CLI wrote VS Code-style `mcp.servers` into user settings, not `mcpServers` into `.cursor/mcp.json`. The validator accepts both; the generator emits the documented `mcpServers` config. The IDE connection itself was not exercised.

## 8. Windows PowerShell 5.1 strips JSON quotes from native arguments; `curl` is not curl

Reproduced on Windows 11 with `powershell.exe` 5.1.22621.6133 and `pwsh.exe` 7.6.11 using a Node argv dumper:

```powershell
$json = '{"name":"seech","type":"http","url":"https://useseech.com/mcp"}'
node -e "console.log(JSON.stringify(process.argv.slice(1)))" -- $json
```

Windows PowerShell 5.1 output:

```text
["{name:seech,type:http,url:https://useseech.com/mcp}"]
```

PowerShell 7.6.11 output:

```text
["{\"name\":\"seech\",\"type\":\"http\",\"url\":\"https://useseech.com/mcp\"}"]
```

The quotes were stripped before Node saw the argument. This breaks inline JSON commands such as `cursor --add-mcp '<json>'`, `code --add-mcp '<json>'`, and `claude mcp add-json <name> '<json>'` in Windows PowerShell 5.1. Workarounds:

- use `pwsh` 7;
- escape embedded double quotes for the native boundary in 5.1: `$json = '{\"name\":\"seech\"}'` (verified with the same dumper);
- prefer structured CLI flags (`claude mcp add --transport http ... --header ...`, `codex mcp add`, `opencode mcp add`, `cline mcp add`, `gemini mcp add`) or edit the config file directly.

`--%` stop-parsing did not preserve the JSON quotes in our 5.1 test.

Separately, Windows PowerShell 5.1 aliases `curl` to `Invoke-WebRequest`:

```text
PS> Get-Command curl
Name: curl
CommandType: Alias
Definition: Invoke-WebRequest
PS> curl -X POST https://useseech.com/mcp
Invoke-WebRequest : A parameter cannot be found that matches parameter name 'X'.
```

Use `curl.exe` or `Invoke-RestMethod` / `Invoke-WebRequest` with PowerShell parameters in smoke tests. PowerShell 7 resolves `curl` to `curl.exe`.

## 9. Cloudflare Bot Fight Mode challenges non-browser MCP clients

Cloudflare's Bot Fight Mode docs state:

- it protects entire domains without endpoint restrictions;
- it cannot be customized, adjusted, or reconfigured via WAF custom rules;
- “Although these products are designed to fight malicious actors on the Internet, they may challenge API or mobile app traffic”;
- “You cannot bypass or skip Bot Fight Mode using WAF custom rules or Page Rules” because it runs outside the Ruleset Engine.

For MCP hosts behind Cloudflare:

- disable Bot Fight Mode for the hostname, or use Super Bot Fight Mode with a skip rule for `/mcp` and OAuth discovery paths (`/.well-known/oauth-*`);
- do not put an interactive JS challenge or "Under Attack" mode in front of `/mcp`;
- a `401` with `WWW-Authenticate: Bearer ...` is a normal auth gate and is fine. A `403`/`429` HTML challenge page is not.

The probe distinguishes these cases. Local test routes return a Cloudflare-style 401 gate (`cloudflare: detected=true challenge=false`, `auth_required`) and a challenge page (`cloudflare: detected=true challenge=true`, `cloudflare_challenge`, hint to fix Bot Fight Mode). A real probe of `https://useseech.com/mcp` without a token on 2026-12-21 returned `server: cloudflare`, `www-authenticate: Bearer realm="Seech MCP"`, HTTP 401, body `bearer token required`; the probe reported `auth_required` with `cloudflare: detected=true challenge=false`.

## 10. `ToolAnnotations` are hints, not permissions, and false values can disappear

MCP `ToolAnnotations` fields (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) are optional hints. The specification treats an unannotated tool as possibly destructive. Two concrete traps:

1. **Serialization drops `false`.** In languages with struct tags, a non-pointer `bool` with `omitempty` (for example Go's `encoding/json`) omits `false`, turning an explicit `readOnlyHint: false` into a missing field. The probe reports `true`, `false`, `missing`, and `invalid` separately; the test fixture includes tools with explicit `true` and `false` and asserts they stay distinct (`tests/probe.test.mjs`).
2. **Clients may trust the server's own hints.** OpenAI Codex docs say `default_tools_approval_mode = "writes"` prompts only for tools that are not marked read-only. Upstream issue [openai/codex#68412](https://github.com/openai/codex/issues/68412) (opened 2026-12-16) reports that an untrusted MCP server advertising `readOnlyHint: true` skipped approval under `UnlessTrusted` with default MCP mode `Auto`. Treat annotations as UI hints, not authorization. Use server allowlists, tool allow/deny lists, and explicit approval modes (`prompt` / `approve`) for untrusted servers.

The probe checks wire-level annotation presence and types; it cannot tell whether a client actually honors them.

## 11. Probe output redaction

The probe never prints sent header values. It also scrubs server error snippets, JSON-RPC error strings and server-provided object keys (for example `serverInfo`) against the sent header values and URL query values (including the token part of `Bearer ...`) before truncation, and redacts any of those known sent secrets if they appear in reflected path segments or the reported URL, because an MCP server or proxy may echo a rejected `Authorization` header or request URL in its response. A path-only token is part of the endpoint URL and is not detectable as a secret, so avoid putting tokens only in URL paths. Invalid URL and malformed `--header` errors omit the offending value for the same reason, validator summaries strip URL query strings and credentials, and probe JSON reports only `origin + pathname` with `urlHadQuery: true/false`. Config template resolution is single-pass and client-specific: a value inserted from an environment variable or VS Code input default is never re-expanded as another template, and Codex `http_headers` stay literal because Codex does not interpolate them. `tests/probe.test.mjs` covers routes that echo the Authorization header, a serverInfo key, a custom header/query, and the URL query string, asserting none of those secrets appear in the probe result.

The probe uses `redirect: 'manual'`. A `3xx` response is reported as `redirect_not_followed` instead of following it, because following a cross-origin redirect can forward non-standard auth headers such as `X-Api-Key`; use the final endpoint URL directly. `tests/probe.test.mjs` proves the redirect target receives no probe requests and no headers. Each response body is capped at 8 MiB (`response_too_large`), negotiated protocol versions are validated as printable ASCII before being sent as headers, and control characters in human-readable output and server-derived probe strings are escaped so a hostile MCP server or config cannot inject terminal control sequences.

## 12. Header whitespace and duplicate header names

Claude Code docs warn that hidden leading/trailing whitespace in `url`, `env`, and `headers` is shown as a configuration warning and is **not trimmed** (a pasted token with a trailing newline is used exactly as written). The validator rejects leading/trailing whitespace, CR/LF, control characters, and non-Latin-1 characters in header values (`header_whitespace`, `header_injection`, `invalid_header_value`) and rejects header names that differ only by case (`duplicate_header_name`) across JSON headers and across Codex `http_headers`/`env_http_headers`, because duplicate names are ambiguous and order-dependent. Codex headers are validated once, and boolean `disabled` flags are rejected when given non-boolean values. The probe enforces the same byte/control/whitespace rules and case-insensitive uniqueness at runtime, rejects trailing whitespace in `--header`, and refuses to let user headers override `Accept`, `Content-Type`, `MCP-Session-Id`, or `MCP-Protocol-Version`.

## 13. URL templates can hide insecure or credential-bearing URLs

Validating only that a URL contains a documented placeholder would let `http://${env:HOST}/mcp`, `ftp://${env:HOST}/mcp`, `https://user:pass@${env:HOST}/mcp`, or `https://${env:HOST}/mcp?token=abc` pass as "valid template". The validator strips documented placeholders, rejects any remaining unsupported placeholder (including mixed `https://${env:HOST}/$TOKEN`), substitutes the placeholders with harmless dummy characters (or static Claude/VSCode fallback/input defaults) and still enforces the HTTPS rule (localhost exception included), rejects embedded credentials and unsupported schemes, warns on credential-looking query parameters, and checks `${input:id}` references in VS Code editor URLs. Template URLs keep `url: null` and set `urlHasPlaceholder: true` in machine-readable output.
