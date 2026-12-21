# Live test log

Date: 2026-12-21
Environment: Windows 11 (`Microsoft Windows NT 10.0.22631.0`), Node.js v22.14.0, PowerShell 7.6.11 (`pwsh`), Windows PowerShell 5.1.22621.6133.

Status terms used in README:

- **Tested live (handshake, vX)** — the client CLI wrote/accepted the config, reported the local server as connected, and the local Streamable HTTP MCP mock observed `initialize`, `notifications/initialized`, `tools/list`, and the configured auth header.
- **Tested live (config, vX)** — the client CLI wrote or read the config in an isolated home/profile. Protocol handshake was not run.
- **Per official docs — PR welcome** — schema checked against official docs only; not run here.

The mock server was a local Node HTTP server on `127.0.0.1` that logged request method, path, headers, and JSON-RPC method. All client homes/profiles were isolated temporary directories; no real user tokens were used. The test token was `live-test-token`.

## Summary

| Client | Version | Mode | What was run | Result |
| --- | --- | --- | --- | --- |
| Cursor / Grok Build (`cursor`) | 3.35.4 | config | `cursor --add-mcp` with isolated `--user-data-dir` | Wrote `mcp.servers.probe` to `User/settings.json`; exit 0; IDE handshake not run |
| Claude Code (`claude-code`) | 2.1.353 | handshake | `claude mcp add --transport http --scope user`, `claude mcp list`, `claude mcp get` | `✔ Connected`; mock saw initialize/initialized/tools/list + auth header |
| Codex (`codex`) | 0.179.0 | config | `codex mcp add ... --bearer-token-env-var`, `codex mcp list/get` using isolated `CODEX_HOME` | Wrote/read `[mcp_servers.probe]`; handshake not run |
| VS Code (`vscode`) | — | docs only | Official MCP configuration reference | Not installed here; PR welcome |
| Windsurf / Devin (`windsurf`) | — | docs only | Official Cascade MCP docs (redirects to docs.devin.ai content) | Not installed here; PR welcome |
| Cline (`cline`) | 3.0.77 | config | `cline mcp add --yes --json`, `cline config mcp --json` | CLI wrote nested `transport`; config reader accepted nested and flat docs shape; handshake not run |
| OpenCode (`opencode`) | 2.6.4 | handshake | `opencode mcp add`, `opencode mcp list` | `✓ probe connected`; mock saw discover/initialize/initialized/tools/list + auth header |
| Gemini CLI (`gemini`) | 0.74.1 | handshake | `gemini mcp add --transport http --scope user`, `gemini mcp list` with isolated home and `GEMINI_CLI_TRUST_WORKSPACE=true` | `Connected` for `httpUrl` and CLI-written `url` + `type: "http"`; `$VAR`/`${VAR}` expanded in headers |

## OpenCode 2.6.4 (handshake)

```text
$ opencode mcp add probe --url http://127.0.0.1:34567/mcp --header 'Authorization=Bearer live-test-token'
MCP server "probe" added to ...\opencode-live\opencode.json
EXIT=0

$ opencode mcp list
✓ probe  connected
EXIT=0
```

Mock server log excerpt:

```json
{"method":"POST","url":"/mcp","accept":"application/json, text/event-stream","authorization":"Bearer live-test-token","mcpProtocolVersion":"2026-07-28","rpcMethod":"server/discover"}
{"method":"POST","url":"/mcp","accept":"application/json, text/event-stream","authorization":"Bearer live-test-token","rpcMethod":"initialize"}
{"method":"POST","url":"/mcp","accept":"application/json, text/event-stream","authorization":"Bearer live-test-token","mcpSessionId":"sess-live-1","mcpProtocolVersion":"2025-11-25","rpcMethod":"notifications/initialized"}
{"method":"POST","url":"/mcp","accept":"application/json, text/event-stream","authorization":"Bearer live-test-token","mcpSessionId":"sess-live-1","mcpProtocolVersion":"2025-11-25","rpcMethod":"tools/list"}
```

Note: in the same isolated setup, `opencode --standalone mcp list` printed `No MCP servers configured` (exit 0), while plain `opencode mcp list` read the project config and connected.

## Gemini CLI 0.74.1 (handshake)

```text
$ gemini mcp add --transport http --scope user --header 'Authorization: Bearer live-test-token' probe2 http://127.0.0.1:34567/mcp
MCP server "probe2" added to user settings. (http)
EXIT_CODE=0
```

`~/.gemini/settings.json` after the command contained both a documented `httpUrl` entry and the CLI-written entry:

```json
{
  "mcpServers": {
    "see": {
      "httpUrl": "http://127.0.0.1:34567/mcp",
      "headers": { "Authorization": "Bearer live-test-token" }
    },
    "probe2": {
      "url": "http://127.0.0.1:34567/mcp",
      "type": "http",
      "headers": { "Authorization": "Bearer live-test-token" }
    }
  }
}
```

With `GEMINI_CLI_TRUST_WORKSPACE=true`:

```text
EXIT_CODE=0
Configured MCP servers:

✓ see: http://127.0.0.1:34567/mcp (http) - Connected
✓ envtest-dollar: http://127.0.0.1:34567/mcp (http) - Connected
✓ envtest-brace: http://127.0.0.1:34567/mcp (http) - Connected
```

`envtest-dollar` used `"Authorization": "Bearer $LIVE_TOKEN"` and `envtest-brace` used `"Bearer ${LIVE_TOKEN}"`; the mock server received `authorization: Bearer live-test-token` for both, confirming header interpolation. Without `GEMINI_CLI_TRUST_WORKSPACE`, the CLI listed both servers as `Disabled` because the isolated folder was untrusted.

## Claude Code 2.1.353 (handshake)

Correct argument order (name and URL before variadic `--header`):

```text
$ claude mcp add --transport http --scope user probe http://127.0.0.1:34567/mcp --header "Authorization: Bearer live-test-token"
Added HTTP MCP server probe with URL: http://127.0.0.1:34567/mcp to user config
Headers: {
  "Authorization": "[REDACTED]"
}
File modified: ...\claude-live\.claude.json
EXIT_CODE=0

$ claude mcp list
Checking MCP server health…

probe: http://127.0.0.1:34567/mcp (HTTP) - ✔ Connected
EXIT_CODE=0

$ claude mcp get probe
probe:
  Scope: User config (available in all your projects)
  Status: ✔ Connected
  Type: http
  URL: http://127.0.0.1:34567/mcp
  Headers:
    Authorization: [REDACTED]
EXIT_CODE=0
```

Mock server saw `initialize`, `notifications/initialized`, `tools/list`, and `authorization: Bearer live-test-token`. Wrong order (`--header` before `probe`) exited 1 with `error: missing required argument 'name'`.

## Codex 0.179.0 (config)

Run with `CODEX_HOME` pointing to an isolated directory (`~/.codex` on Windows is resolved from the OS profile, not only `USERPROFILE`, so `CODEX_HOME` must be set explicitly):

```text
$ codex mcp add probe --url http://127.0.0.1:34567/mcp --bearer-token-env-var LIVE_TOKEN
Added global MCP server 'probe'.
EXIT_CODE=0

$ cat $CODEX_HOME/config.toml
[mcp_servers.probe]
url = "http://127.0.0.1:34567/mcp"
bearer_token_env_var = "LIVE_TOKEN"

$ codex mcp list
Name   Url                         Bearer Token Env Var  Status   Auth
probe  http://127.0.0.1:34567/mcp  LIVE_TOKEN            enabled  Bearer token
EXIT_CODE=0
```

`codex mcp get probe` reported `transport: streamable_http`, the URL, and `bearer_token_env_var: LIVE_TOKEN`. The CLI printed a warning about `CODEX_HOME` being under the system temp directory (helper PATH aliases not created); it did not affect config read/write. No protocol handshake was run because the CLI had no non-interactive MCP health probe without starting a model session.

## Cline 3.0.77 (config)

```text
$ cline mcp add probe http://127.0.0.1:34567/mcp --transport http --header "Authorization: Bearer live-test-token" --yes --json
{"name":"probe","status":"installed","transport":{"type":"streamableHttp","url":"http://127.0.0.1:34567/mcp","headers":{"Authorization":"Bearer live-test-token"}},"warnings":[]}
EXIT_CODE=0
```

`cline_mcp_settings.json` was written with a nested `transport` object (see `docs/BUGS.md` §4). A separate isolated run with the flat docs shape (`type`, `url`, `headers` at the server entry level) also produced:

```text
[{"name":"probe","transportType":"streamableHttp","disabled":false,"path":"...\\cline_mcp_settings.json"}]
```

No protocol handshake was run.

## Cursor 3.35.4 (config)

`cursor --version` printed `3.35.4` (and the CLI usage header says `grok-build`). Run with isolated user-data and extensions directories via Electron-as-Node:

```text
$ Cursor.exe cli.js --user-data-dir <tmp>/user-data --extensions-dir <tmp>/extensions --add-mcp '{"name":"probe","type":"http","url":"http://127.0.0.1:34567/mcp","headers":{"Authorization":"Bearer live-test-token"}}'
stdout: Added MCP servers: probe
stderr:
EXIT_CODE=0
```

The file `user-data/User/settings.json` contained:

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

The documented `.cursor/mcp.json` `mcpServers` shape was validated by tests and official docs, but the IDE handshake was not run.

## Real endpoint probe

```text
$ node bin/mcp-matrix.mjs probe --url https://useseech.com/mcp
FAIL https://useseech.com/mcp
  error [auth_required] at initialize: HTTP 401: authentication required (bearer token required)
  httpStatus: 401
  www-authenticate: Bearer realm="Seech MCP"
  hint: Pass the token with --header "Authorization: Bearer ..." or probe from a config with the env variable set.
  cloudflare: detected=true challenge=false
EXIT=1
```

This is the expected auth gate for an unauthenticated request; it confirms the endpoint is reachable through Cloudflare and returns a clean 401 with `WWW-Authenticate`.

## Docs-only clients

- **VS Code**: checked against <https://code.visualstudio.com/docs/agents/reference/mcp-configuration>. `code` was not installed. Both editor `servers` and portable Copilot `mcpServers` schemas are implemented in the validator and covered by tests.
- **Windsurf / Devin**: checked against <https://docs.windsurf.com/plugins/cascade/mcp> (content served from docs.devin.ai). Neither Windsurf nor Devin CLI was installed. `serverUrl` and `url` are accepted by the validator; `httpUrl` is rejected with a hint.

## Re-running locally

Any client can be tested with the local mock server used by the test suite:

```bash
npm test
node bin/mcp-matrix.mjs validate --all
```

To add live evidence for a docs-only client, run its CLI against a local Streamable HTTP MCP server, add the version/date/mode/scope to `live` in `src/clients.mjs`, add the safe transcript here, run `node scripts/sync.mjs`, then `npm run check`. Never paste real tokens.
