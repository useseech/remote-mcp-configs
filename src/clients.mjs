export const VERSION = '0.1.0';

export const EXAMPLE_NAME = 'example';
export const EXAMPLE_URL = 'https://mcp.example.com/mcp';
export const EXAMPLE_TOKEN_ENV = 'MCP_TOKEN';

export const STATUS_LIVE = 'live';
export const STATUS_DOCS = 'docs';

export const CLIENTS = [
  {
    id: 'cursor',
    name: 'Cursor / Grok Build',
    exampleFile: 'configs/cursor.mcp.json',
    format: 'json',
    configFiles: ['~/.cursor/mcp.json', '.cursor/mcp.json', 'User/settings.json (mcp.servers from --add-mcp 3.35.4)'],
    docsUrl: 'https://cursor.com/docs/context/mcp',
    envSyntax: '${env:NAME}',
    status: STATUS_LIVE,
    live: {
      version: '3.35.4',
      date: '2026-12-21',
      mode: 'config',
      scope: '`cursor --add-mcp` in an isolated `--user-data-dir` wrote `mcp.servers.probe` to `User/settings.json`; IDE handshake was not run.',
    },
    table: {
      config: '`mcp.json` → `mcpServers`; CLI 3.35.4 writes `settings.json` → `mcp.servers`',
      shape: '`<name>.url` + `headers`',
      token: '`${env:NAME}`',
      trap: '`serverUrl`/`httpUrl` are ignored; docs and `--add-mcp` use different stores',
    },
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    exampleFile: 'configs/claude-code.mcp.json',
    format: 'json',
    configFiles: ['.mcp.json (project)', '~/.claude.json (user/local)'],
    docsUrl: 'https://code.claude.com/docs/en/mcp',
    envSyntax: '${NAME}',
    status: STATUS_LIVE,
    live: {
      version: '2.1.353',
      date: '2026-12-21',
      mode: 'handshake',
      scope: '`claude mcp add --transport http` wrote `type: "http"`; `claude mcp list` showed `✔ Connected`; the mock server received `initialize`, `notifications/initialized`, `tools/list` and the Authorization header.',
    },
    table: {
      config: '`.mcp.json` / `~/.claude.json` → `mcpServers`',
      shape: '`type: "http"` (or `"streamable-http"`) + `url` + `headers`',
      token: '`${NAME}` / `${NAME:-default}`',
      trap: '`url` without `type` is read as stdio and skipped; `--header` is variadic, put name and URL first',
    },
  },
  {
    id: 'codex',
    name: 'Codex',
    exampleFile: 'configs/codex.config.toml',
    format: 'toml',
    configFiles: ['~/.codex/config.toml', '.codex/config.toml'],
    docsUrl: 'https://developers.openai.com/codex/mcp/',
    envSyntax: 'bearer_token_env_var',
    status: STATUS_LIVE,
    live: {
      version: '0.179.0',
      date: '2026-12-21',
      mode: 'config',
      scope: '`codex mcp add` wrote `[mcp_servers.probe]` with `url` and `bearer_token_env_var`; `codex mcp list` and `codex mcp get` read it back; protocol handshake was not run.',
    },
    table: {
      config: '`config.toml` → `[mcp_servers.<name>]`',
      shape: '`url` + `bearer_token_env_var` or `http_headers` / `env_http_headers`',
      token: '`bearer_token_env_var = "NAME"`',
      trap: '`bearer_token_env_var` takes a variable name, not the token; `${...}` is not interpolated in `http_headers`',
    },
  },
  {
    id: 'vscode',
    name: 'VS Code',
    exampleFile: 'configs/vscode.mcp.json',
    format: 'json',
    configFiles: ['.vscode/mcp.json (servers, editor)', '.mcp.json / ~/.copilot/mcp-config.json (mcpServers, portable Copilot)'],
    docsUrl: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
    envSyntax: '${input:id} (editor) / ${NAME} (portable)',
    status: STATUS_DOCS,
    live: null,
    table: {
      config: '`.vscode/mcp.json` → `servers`; portable Copilot `.mcp.json` → `mcpServers`',
      shape: '`type: "http"` + `url` + `headers`',
      token: '`${input:id}` with `inputs` (editor); `${NAME}` (portable)',
      trap: 'Two separate schemas and variable syntaxes; `servers` and `mcpServers` do not mix',
    },
  },
  {
    id: 'windsurf',
    name: 'Windsurf / Devin',
    exampleFile: 'configs/windsurf.mcp_config.json',
    format: 'json',
    configFiles: ['~/.config/devin/mcp_config.json', '%AppData%/devin/mcp_config.json', '~/.codeium/windsurf/mcp_config.json (editor discovery)'],
    docsUrl: 'https://docs.windsurf.com/plugins/cascade/mcp',
    envSyntax: '${env:NAME}',
    status: STATUS_DOCS,
    live: null,
    table: {
      config: '`mcp_config.json` → `mcpServers`',
      shape: '`<name>.serverUrl` (docs also accept `url`) + `headers`',
      token: '`${env:NAME}`',
      trap: '`httpUrl` is ignored; Cortex-managed config moved to `~/.config/devin` / `%AppData%/devin`',
    },
  },
  {
    id: 'cline',
    name: 'Cline',
    exampleFile: 'configs/cline.cline_mcp_settings.json',
    format: 'json',
    configFiles: ['~/.cline/data/settings/cline_mcp_settings.json', '$CLINE_MCP_SETTINGS_PATH'],
    docsUrl: 'https://docs.cline.bot/mcp/connecting-to-a-remote-server',
    envSyntax: 'literal placeholder (docs show literal headers)',
    status: STATUS_LIVE,
    live: {
      version: '3.0.77',
      date: '2026-12-21',
      mode: 'config',
      scope: '`cline mcp add --transport http --yes` wrote nested `transport`; `cline config mcp --json` recognized both the nested CLI shape and the flat docs shape; protocol handshake was not run.',
    },
    table: {
      config: '`cline_mcp_settings.json` → `mcpServers`',
      shape: '`type: "streamableHttp"` + `url` + `headers`; CLI 3.0.77 also writes nested `transport`',
      token: 'literal header in docs; template uses `<YOUR_MCP_TOKEN>`',
      trap: 'Omitted `type` defaults to legacy SSE; docs are flat while CLI 3.0.77 writes nested `transport`',
    },
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    exampleFile: 'configs/opencode.opencode.jsonc',
    format: 'json',
    configFiles: ['opencode.json / opencode.jsonc (project)', 'global config via opencode mcp add --global'],
    docsUrl: 'https://opencode.ai/docs/mcp-servers/',
    envSyntax: '{env:NAME}',
    status: STATUS_LIVE,
    live: {
      version: '2.6.4',
      date: '2026-12-21',
      mode: 'handshake',
      scope: '`opencode mcp add` wrote V2 `mcp.servers`; `opencode mcp list` printed `✓ probe  connected`; the mock server received `initialize`, `notifications/initialized`, `tools/list` and the Authorization header.',
    },
    table: {
      config: '`opencode.json(c)` → `mcp.servers` (V2)',
      shape: '`type: "remote"` + `url` + `headers` + `oauth: false` for static headers',
      token: '`{env:NAME}`',
      trap: 'V1 `mcp.<name>` and `mcpServers` are ignored by V2; `enabled` is not a field, use `disabled`',
    },
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    exampleFile: 'configs/gemini.settings.json',
    format: 'json',
    configFiles: ['~/.gemini/settings.json', '.gemini/settings.json'],
    docsUrl: 'https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md',
    envSyntax: '$NAME or ${NAME}',
    status: STATUS_LIVE,
    live: {
      version: '0.74.1',
      date: '2026-12-21',
      mode: 'handshake',
      scope: '`gemini mcp add --transport http` wrote `url` + `type: "http"`; `gemini mcp list` showed `Connected` for both `httpUrl` and the CLI shape; `$VAR`/`${VAR}` header interpolation reached the mock server.',
    },
    table: {
      config: '`settings.json` → `mcpServers`',
      shape: '`<name>.httpUrl` + `headers`; CLI 0.74.1 also accepts `url` + `type: "http"`',
      token: '`$NAME` / `${NAME}` in header values (verified on 0.74.1)',
      trap: 'Bare `url` means legacy SSE; docs say `httpUrl` while CLI 0.74.1 writes `url` + `type: "http"`; avoid `_` in server names',
    },
  },
];

export function getClient(id) {
  const client = CLIENTS.find((item) => item.id === id);
  if (!client) {
    const ids = CLIENTS.map((item) => item.id).join(', ');
    const error = new Error(`Unknown client "${id}". Expected one of: ${ids}`);
    error.code = 'unknown_client';
    throw error;
  }
  return client;
}

export function statusLabel(client) {
  if (client.status === STATUS_LIVE && client.live) {
    return `Tested live (${client.live.mode}, v${client.live.version})`;
  }
  return 'Per official docs — PR welcome';
}

function cell(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function renderMatrixTable(clients = CLIENTS) {
  const lines = [
    '| Client | Config file & key | Streamable HTTP fields | Token reference | Status | Common trap |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const client of clients) {
    lines.push(
      `| **${cell(client.name)}** (\`${client.id}\`) | ${cell(client.table.config)} | ${cell(client.table.shape)} | ${cell(client.table.token)} | ${cell(statusLabel(client))} | ${cell(client.table.trap)} |`,
    );
  }
  return lines.join('\n');
}

export function renderClientDetails(clients = CLIENTS) {
  const blocks = [];
  for (const client of clients) {
    const lines = [];
    lines.push(`### ${client.name} (\`${client.id}\`)`);
    lines.push('');
    lines.push(`- Status: **${statusLabel(client)}**`);
    if (client.live) {
      lines.push(`- Live check (${client.live.date}): ${client.live.scope}`);
    } else {
      lines.push(`- Live check: not run in this repository's environment. PRs with version, OS, and output are welcome.`);
    }
    lines.push(`- Official docs: ${client.docsUrl}`);
    lines.push(`- Config file(s): ${client.configFiles.map((item) => `\`${item}\``).join(', ')}`);
    lines.push(`- Template: [\`${client.exampleFile}\`](${client.exampleFile})`);
    lines.push('');
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n');
}
