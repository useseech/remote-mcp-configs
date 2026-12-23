import { CLIENTS, getClient } from './clients.mjs';
import { ConfigParseError, parseJsonc } from './jsonc.mjs';
import { parseToml } from './toml.mjs';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const HEADER_NON_LATIN1_RE = /[^\u0000-\u00ff]/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVER_NAME_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SENSITIVE_HEADER_RE = /(?:^|[-_])(?:authorization|authentication|auth|api[-_]?key|key|token|secret|cookie|password|passcode|credential|session)(?:$|[-_])/i;
const UNKNOWN_PLACEHOLDER_RE = /\$\{|\$[A-Za-z_][A-Za-z0-9_]*|\{env:/;
const LEADING_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const VSCODE_INPUT_TYPES = new Set(['promptString', 'pickString', 'command']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function checkBooleanField(ctx, entry, key, path) {
  if (hasOwn(entry, key) && typeof entry[key] !== 'boolean') {
    ctx.error('invalid_field', displayPath(path, key), `"${key}" must be a boolean.`);
  }
}

function displayPath(parent, key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function makeContext(client, fileName) {
  return {
    client,
    fileName,
    errors: [],
    warnings: [],
    notes: [],
    servers: [],
    error(code, path, message, hint) {
      this.errors.push(hint ? { code, path, message, hint } : { code, path, message });
    },
    warn(code, path, message, hint) {
      this.warnings.push(hint ? { code, path, message, hint } : { code, path, message });
    },
    note(message) {
      if (!this.notes.includes(message)) this.notes.push(message);
    },
  };
}

function checkUnknownKeys(ctx, value, allowed, path) {
  for (const key of Object.keys(value)) {
    if ((key === 'serverUrl' || key === 'httpUrl') && !allowed.has(key)) continue;
    if (!allowed.has(key)) {
      ctx.warn(
        'unknown_key',
        displayPath(path, key),
        `Key "${key}" is not recognized for ${ctx.client.name}; it may be silently ignored.`,
        'Remove it or check the official docs linked in README.md.',
      );
    }
  }
}

function hasPlaceholder(value) {
  return /\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z]+:[^}]+\}|<[^>]+>|\bYOUR_[A-Z0-9_]+\b/.test(value);
}

function validateHeaders(ctx, headers, path, { variant, inputIds } = {}) {
  if (headers === undefined) return [];
  if (!isObject(headers)) {
    ctx.error('invalid_headers', path, '"headers" must be an object mapping header names to string values.');
    return [];
  }
  const names = [];
  const lowerSeen = new Map();
  for (const [name, value] of Object.entries(headers)) {
    const valuePath = displayPath(path, name);
    if (!HEADER_NAME_RE.test(name)) {
      ctx.error('invalid_header_name', valuePath, `Header name ${JSON.stringify(name)} is not a valid HTTP token.`);
    }
    if (lowerSeen.has(name.toLowerCase())) {
      ctx.error(
        'duplicate_header_name',
        valuePath,
        `Header "${name}" duplicates "${lowerSeen.get(name.toLowerCase())}" ignoring case.`,
        'Keep only one Authorization header.',
      );
    } else {
      lowerSeen.set(name.toLowerCase(), name);
    }
    names.push(name);
    if (typeof value !== 'string') {
      ctx.error('invalid_header_value', valuePath, `Header "${name}" must have a string value.`);
      continue;
    }
    if (/[\r\n]/.test(value)) {
      ctx.error('header_injection', valuePath, `Header "${name}" contains a line break.`);
      continue;
    }
    if (HEADER_CONTROL_RE.test(value)) {
      ctx.error('invalid_header_value', valuePath, `Header "${name}" contains invalid control characters.`);
      continue;
    }
    if (HEADER_NON_LATIN1_RE.test(value)) {
      ctx.error('invalid_header_value', valuePath, `Header "${name}" contains characters outside the ISO-8859-1 HTTP header range.`);
      continue;
    }
    if (value !== value.trim()) {
      ctx.error(
        'header_whitespace',
        valuePath,
        `Header "${name}" has leading or trailing whitespace.`,
        'Tokens must not have surrounding spaces; clients do not always trim them.',
      );
    }
    if (value === '') {
      ctx.warn('empty_header_value', valuePath, `Header "${name}" is empty.`);
    }
    if (value !== '' && SENSITIVE_HEADER_RE.test(name) && !hasPlaceholder(value)) {
      ctx.warn(
        'literal_auth_header',
        valuePath,
        `Header "${name}" contains a literal credential; keep this file private or use an environment reference.`,
      );
    }
    checkHeaderEnvSyntax(ctx, value, valuePath, name, { variant, inputIds });
  }
  return names;
}

function stripSupportedTemplates(value, patterns) {
  let rest = value;
  for (const pattern of patterns) rest = rest.replace(pattern, '');
  return rest;
}

function checkHeaderEnvSyntax(ctx, value, path, headerName, { variant, inputIds } = {}) {
  const id = ctx.client.id;
  const unsupported = (patterns) => /\$\{|\$[A-Za-z_]|\{env:/.test(stripSupportedTemplates(value, patterns));
  if (id === 'cursor' || id === 'windsurf') {
    if (unsupported([/\$\{env:[A-Za-z_][A-Za-z0-9_]*\}/g])) {
      ctx.warn(
        'env_syntax',
        path,
        `${ctx.client.name} examples use \${env:NAME}; other placeholder forms may not be expanded.`,
        `Use \${env:${headerName === 'Authorization' ? 'MCP_TOKEN' : 'NAME'}} syntax.`,
      );
    }
  } else if (id === 'claude-code') {
    if (unsupported([/\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g])) {
      ctx.warn('env_syntax', path, 'Claude Code uses ${NAME} or ${NAME:-default}, not ${env:NAME} or bare $NAME.');
    }
  } else if (id === 'opencode') {
    if (/\$\{?[A-Za-z_]/.test(value) || unsupported([/\{env:[A-Za-z_][A-Za-z0-9_]*\}/g])) {
      ctx.warn(
        'env_syntax',
        path,
        'OpenCode JSON uses {env:NAME}; shell-style $NAME / ${NAME} is not expanded in JSON strings.',
      );
    }
  } else if (id === 'gemini') {
    if (unsupported([/\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g])) {
      ctx.warn('env_syntax', path, 'Gemini CLI 0.74.1 expands $NAME and ${NAME}; ${env:NAME} may be sent literally.');
    }
  } else if (id === 'codex') {
    if (/\$\{|\$[A-Za-z_]|\{env:/.test(value)) {
      ctx.warn(
        'env_syntax',
        path,
        'Codex does not interpolate environment variables inside http_headers values.',
        'Use env_http_headers or bearer_token_env_var instead.',
      );
    }
  } else if (id === 'cline') {
    if (/\$\{|\$[A-Za-z_]|\{env:/.test(value)) {
      ctx.warn(
        'env_syntax',
        path,
        'Cline docs show literal header values; template syntax may be sent literally.',
        'Use a literal token in this private file or replace the placeholder before use.',
      );
    }
  } else if (id === 'vscode') {
    const inputRefs = [...value.matchAll(/\$\{input:([^}]+)\}/g)].map((match) => match[1]);
    if (variant === 'portable') {
      if (inputRefs.length) {
        ctx.error(
          'unsupported_portable_input',
          path,
          'Portable Copilot configs do not support ${input:...} variables.',
          'Use ${NAME} and provide the variable in the environment of the host running Copilot.',
        );
      }
      if (unsupported([/\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g])) {
        ctx.warn('env_syntax', path, 'Portable Copilot configs use ${NAME} or ${NAME:-default}, not shell-style $NAME / ${env:NAME}.');
      }
    } else {
      for (const ref of inputRefs) {
        if (!inputIds || !inputIds.has(ref)) {
          ctx.error(
            'unknown_input_reference',
            path,
            `Header references \${input:${ref}} but no matching entry exists in top-level "inputs".`,
          );
        }
      }
      if (unsupported([/\$\{input:[^}]+\}|\$\{env:[A-Za-z_][A-Za-z0-9_]*\}/g])) {
        ctx.warn(
          'env_syntax',
          path,
          'VS Code editor-managed config uses ${input:id} or ${env:NAME}, not bare ${NAME} or $NAME.',
        );
      }
    }
  }
}

function urlTemplatePattern(clientId, variant) {
  if (clientId === 'cursor' || clientId === 'windsurf') {
    return /\$\{env:[A-Za-z_][A-Za-z0-9_]*\}/g;
  }
  if (clientId === 'claude-code') {
    return /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g;
  }
  if (clientId === 'vscode') {
    return variant === 'portable'
      ? /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g
      : /\$\{(?:input:[^}]+|env:[A-Za-z_][A-Za-z0-9_]*)\}/g;
  }
  if (clientId === 'opencode') {
    return /\{env:[A-Za-z_][A-Za-z0-9_]*\}/g;
  }
  if (clientId === 'gemini') {
    return /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g;
  }
  return null;
}

function isSupportedUrlTemplate(value, clientId, variant) {
  if (value !== value.trim()) return false;
  const pattern = urlTemplatePattern(clientId, variant);
  if (!pattern || !pattern.test(value)) return false;
  const hasScheme = LEADING_SCHEME_RE.test(value);
  return hasScheme || /^(?:\$\{|\$[A-Za-z_]|\{env:)/.test(value);
}

function fallbackUrlForWholeTemplate(value, clientId, variant) {
  if (clientId !== 'claude-code' && !(clientId === 'vscode' && variant === 'portable')) return null;
  const match = /^\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}$/.exec(value);
  return match ? match[1] : null;
}

function templateProbeUrl(value, clientId, variant, inputDefaults = null) {
  const pattern = urlTemplatePattern(clientId, variant);
  const hasScheme = LEADING_SCHEME_RE.test(value);
  const wholeFallback = fallbackUrlForWholeTemplate(value, clientId, variant);
  if (wholeFallback !== null) return wholeFallback;
  return value.replace(pattern, (match, offset, source) => {
    const inputMatch = clientId === 'vscode' && variant !== 'portable'
      ? /^\$\{input:([^}]+)\}$/.exec(match)
      : null;
    if (inputMatch && inputDefaults && inputDefaults.has(inputMatch[1])) {
      return inputDefaults.get(inputMatch[1]);
    }
    if (!hasScheme && offset === 0) {
      const fallbackMatch = /^\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}$/.exec(match);
      if (fallbackMatch) return fallbackMatch[1];
      return 'https://placeholder.invalid/mcp';
    }
    const previous = offset > 0 ? source[offset - 1] : '';
    const next = source[offset + match.length] || '';
    if (previous === '[' && next === ']') return '::1';
    if (previous === ':' || previous === ']' || /[0-9]/.test(previous)) return '1';
    return 'a';
  });
}

function findUnsupportedPlaceholder(value, clientId, variant) {
  const pattern = urlTemplatePattern(clientId, variant);
  const leftover = pattern ? value.replace(pattern, '') : value;
  return UNKNOWN_PLACEHOLDER_RE.test(leftover);
}

function validateParsedUrl(ctx, parsed, path) {
  if (parsed.username || parsed.password) {
    ctx.error('embedded_credentials', path, 'URL must not contain a username or password.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    ctx.error('unsupported_scheme', path, `URL scheme "${parsed.protocol}" is not supported; use https://.`);
  } else if (parsed.protocol === 'http:') {
    const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
    if (local) {
      ctx.warn('localhost_http', path, 'Using plain http:// for localhost; use https:// for remote endpoints.');
    } else {
      ctx.error('insecure_http', path, 'Remote MCP endpoints must use https://.');
    }
  }
  if (parsed.hash) {
    ctx.warn('url_fragment', path, 'URL contains a fragment; fragments are not sent in HTTP requests.');
  }
  for (const [key, paramValue] of parsed.searchParams) {
    if (/(token|key|secret|auth|password|passcode|signature|sig|credential)/i.test(key) && paramValue) {
      ctx.warn('secret_in_url', path, 'URL query appears to carry a credential; query strings leak into logs and history.');
      break;
    }
  }
}

function validateUrl(ctx, value, path, { variant, inputIds, inputDefaults } = {}) {
  if (typeof value !== 'string') {
    ctx.error('invalid_url', path, 'URL must be a string.');
    return null;
  }
  if (value === '') {
    ctx.error('invalid_url', path, 'URL is empty.');
    return null;
  }
  if (value !== value.trim()) {
    ctx.error('url_whitespace', path, 'URL has leading or trailing whitespace.');
  }
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    ctx.error('invalid_url', path, 'URL contains control characters (value omitted to avoid echoing secrets).');
    return null;
  }
  if (isSupportedUrlTemplate(value, ctx.client.id, variant)) {
    if (ctx.client.id === 'vscode' && variant !== 'portable') {
      for (const match of value.matchAll(/\$\{input:([^}]+)\}/g)) {
        const ref = match[1];
        if (!inputIds || !inputIds.has(ref)) {
          ctx.error(
            'unknown_input_reference',
            path,
            `URL references \${input:${ref}} but no matching entry exists in top-level "inputs".`,
          );
        }
      }
    }
    if (findUnsupportedPlaceholder(value, ctx.client.id, variant)) {
      ctx.error('invalid_url', path, 'URL contains a placeholder that this client does not document (value omitted to avoid echoing secrets).');
      return null;
    }
    const probeValue = templateProbeUrl(value, ctx.client.id, variant, inputDefaults);
    if (/[\u0000-\u001f\u007f-\u009f]/.test(probeValue)) {
      ctx.error('invalid_url', path, 'URL template resolves to a value containing control characters (value omitted to avoid echoing secrets).');
      return null;
    }
    if (probeValue !== probeValue.trim()) {
      ctx.error('invalid_url', path, 'URL template resolves to a value with leading or trailing whitespace (value omitted to avoid echoing secrets).');
      return null;
    }
    let parsed;
    try {
      parsed = new URL(probeValue);
    } catch {
      ctx.error('invalid_url', path, 'URL template is not a valid absolute URL after substituting placeholders (value omitted to avoid echoing secrets).');
      return null;
    }
    validateParsedUrl(ctx, parsed, path);
    return null;
  }
  if (findUnsupportedPlaceholder(value, ctx.client.id, variant)) {
    ctx.error('invalid_url', path, 'URL contains a placeholder that this client does not document (value omitted to avoid echoing secrets).');
    return null;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    ctx.error('invalid_url', path, 'URL is not a valid absolute URL (value omitted to avoid echoing secrets).');
    return null;
  }
  validateParsedUrl(ctx, parsed, path);
  return parsed;
}

function registerServer(ctx, server) {
  const parsed = validateUrl(ctx, server.url, server.urlPath, {
    variant: server.variant,
    inputIds: server.inputIds,
    inputDefaults: server.inputDefaults,
  });
  const urlIsTemplate = parsed === null && typeof server.url === 'string' && isSupportedUrlTemplate(server.url, ctx.client.id, server.variant);
  const headerNames = validateHeaders(ctx, server.headers, server.headersPath, {
    variant: server.variant,
    inputIds: server.inputIds,
  });
  const normalized = {
    name: server.name,
    url: parsed ? `${parsed.origin}${parsed.pathname}` : null,
    transport: 'streamable-http',
    variant: server.variant,
    disabled: server.disabled === true,
    headers: headerNames,
  };
  if (urlIsTemplate) normalized.urlHasPlaceholder = true;
  if (server.bearerTokenEnvVar) normalized.bearerTokenEnvVar = server.bearerTokenEnvVar;
  if (server.envHttpHeaders) normalized.envHttpHeaders = server.envHttpHeaders;
  if (parsed) normalized.host = parsed.host;
  ctx.servers.push(normalized);
}

function checkUrlAliases(ctx, entry, path, { allowedKeys, hint }) {
  let found = false;
  for (const key of ['serverUrl', 'httpUrl']) {
    if (hasOwn(entry, key)) {
      found = true;
      if (!allowedKeys.has(key)) {
        ctx.error(
          'wrong_url_key',
          displayPath(path, key),
          `Key "${key}" is not used by ${ctx.client.name} for Streamable HTTP and may be silently ignored.`,
          hint,
        );
      }
    }
  }
  return found;
}

function eachServer(ctx, servers, topPath, visit) {
  const entries = Object.entries(servers);
  if (entries.length === 0) return;
  for (const [name, entry] of entries) {
    const path = displayPath(topPath, name);
    if (!name.trim()) {
      ctx.error('invalid_server_name', path, 'Server name must not be empty.');
    } else if (name !== name.trim()) {
      ctx.warn('server_name_whitespace', path, 'Server name has leading or trailing whitespace.');
    }
    if (SERVER_NAME_CONTROL_RE.test(name)) {
      ctx.error('invalid_server_name', path, 'Server name contains control characters.');
    }
    if (!isObject(entry)) {
      ctx.error('invalid_server_entry', path, 'Server entry must be an object.');
      continue;
    }
    visit(name, entry, path);
  }
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

function validateCursor(root, ctx) {
  let servers;
  let topPath;
  let variant;
  if (isObject(root.mcpServers)) {
    servers = root.mcpServers;
    topPath = '$.mcpServers';
    variant = 'mcp-json';
  } else if (isObject(root.mcp) && isObject(root.mcp.servers)) {
    servers = root.mcp.servers;
    topPath = '$.mcp.servers';
    variant = 'settings-mcp-servers';
    ctx.note('Cursor 3.35.4 `--add-mcp` wrote `mcp.servers` in User/settings.json; official docs describe `mcpServers` in mcp.json. Both shapes are accepted.');
  } else {
    ctx.error(
      'missing_mcp_servers',
      '$',
      'Expected a top-level "mcpServers" object (mcp.json) or "mcp.servers" (settings.json written by Cursor 3.35.4 --add-mcp).',
    );
    return;
  }

  const allowed = new Set(['url', 'headers', 'type', 'auth', 'disabled', 'timeout']);
  eachServer(ctx, servers, topPath, (name, entry, path) => {
    if (hasOwn(entry, 'command')) {
      ctx.error('stdio_target', path, 'This validator targets remote Streamable HTTP servers; this entry looks like stdio.');
      return;
    }
    checkUrlAliases(ctx, entry, path, {
      allowedKeys: allowed,
      hint: 'Cursor remote entries use "url" under mcpServers (or mcp.servers in settings.json).',
    });
    if (!hasOwn(entry, 'url')) {
      if (!hasOwn(entry, 'serverUrl') && !hasOwn(entry, 'httpUrl')) {
        ctx.error('missing_url', path, 'Remote server entry is missing "url".');
      }
      return;
    }
    if (hasOwn(entry, 'type') && !['http', 'streamableHttp', 'streamable-http'].includes(entry.type)) {
      ctx.error('invalid_type', displayPath(path, 'type'), 'Cursor entry type must be "http" when present; invalid value omitted.');
    }
    checkBooleanField(ctx, entry, 'disabled', path);
    checkUnknownKeys(ctx, entry, allowed, path);
    registerServer(ctx, {
      name,
      url: entry.url,
      urlPath: displayPath(path, 'url'),
      headers: entry.headers,
      headersPath: displayPath(path, 'headers'),
      variant,
      disabled: entry.disabled === true,
    });
  });
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

function validateClaudeCode(root, ctx) {
  if (!isObject(root.mcpServers)) {
    ctx.error('missing_mcp_servers', '$', 'Expected a top-level "mcpServers" object in .mcp.json or ~/.claude.json.');
    return;
  }
  const allowed = new Set(['type', 'url', 'headers', 'headersHelper', 'timeout', 'alwaysLoad', 'discoveryCache', 'oauth']);
  eachServer(ctx, root.mcpServers, '$.mcpServers', (name, entry, path) => {
    if (hasOwn(entry, 'command')) {
      ctx.error('stdio_target', path, 'This validator targets remote Streamable HTTP servers; this entry looks like stdio.');
      return;
    }
    checkUrlAliases(ctx, entry, path, {
      allowedKeys: allowed,
      hint: 'Claude Code uses "type": "http" plus "url" and "headers".',
    });
    if (!hasOwn(entry, 'type')) {
      ctx.error(
        'missing_type',
        path,
        'Claude Code reads an entry with "url" but no "type" as stdio and skips it.',
        'Add "type": "http" (or "streamable-http").',
      );
    } else if (entry.type === 'sse' || entry.type === 'ws' || entry.type === 'stdio' || entry.type === 'sdk') {
      ctx.error('unsupported_transport', displayPath(path, 'type'), `Transport ${JSON.stringify(entry.type)} is not Streamable HTTP.`);
    } else if (!['http', 'streamable-http'].includes(entry.type)) {
      ctx.error('invalid_type', displayPath(path, 'type'), 'Unknown type; expected "http" or "streamable-http" (value omitted).');
    }
    if (!hasOwn(entry, 'url')) {
      if (!hasOwn(entry, 'serverUrl') && !hasOwn(entry, 'httpUrl')) {
        ctx.error('missing_url', path, 'Remote server entry is missing "url".');
      }
      return;
    }
    checkUnknownKeys(ctx, entry, allowed, path);
    registerServer(ctx, {
      name,
      url: entry.url,
      urlPath: displayPath(path, 'url'),
      headers: entry.headers,
      headersPath: displayPath(path, 'headers'),
      variant: 'mcp-json',
    });
  });
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

function validateCodex(root, ctx) {
  if (!isObject(root.mcp_servers)) {
    ctx.error('missing_mcp_servers', '$', 'Expected a [mcp_servers.<name>] table in config.toml.');
    return;
  }
  const allowed = new Set([
    'url',
    'bearer_token_env_var',
    'http_headers',
    'env_http_headers',
    'http_headers_helper',
    'enabled',
    'enabled_tools',
    'disabled_tools',
    'default_tools_approval_mode',
    'tools',
    'startup_timeout_sec',
    'tool_timeout_sec',
    'required',
    'startup_readiness',
    'environment_id',
    'description',
    'auth',
    'oauth',
    'scopes',
  ]);
  eachServer(ctx, root.mcp_servers, '$.mcp_servers', (name, entry, path) => {
    if (hasOwn(entry, 'command')) {
      ctx.error('stdio_target', path, 'This validator targets remote Streamable HTTP servers; this entry looks like stdio.');
      return;
    }
    checkUrlAliases(ctx, entry, path, {
      allowedKeys: allowed,
      hint: 'Codex uses url = "https://..." inside [mcp_servers.<name>].',
    });
    if (!hasOwn(entry, 'url')) {
      if (!hasOwn(entry, 'serverUrl') && !hasOwn(entry, 'httpUrl')) {
        ctx.error('missing_url', path, 'Remote server table is missing "url".');
      }
      return;
    }
    checkUnknownKeys(ctx, entry, allowed, path);
    if (hasOwn(entry, 'enabled') && typeof entry.enabled !== 'boolean') {
      ctx.error('invalid_field', displayPath(path, 'enabled'), '"enabled" must be a boolean.');
    }
    let bearerTokenEnvVar;
    if (hasOwn(entry, 'bearer_token_env_var')) {
      if (typeof entry.bearer_token_env_var !== 'string' || !ENV_NAME_RE.test(entry.bearer_token_env_var)) {
        ctx.error(
          'invalid_env_var_name',
          displayPath(path, 'bearer_token_env_var'),
          'bearer_token_env_var must be an environment variable name, not a token value.',
          'Example: bearer_token_env_var = "MCP_TOKEN".',
        );
      } else {
        bearerTokenEnvVar = entry.bearer_token_env_var;
      }
    }
    const httpHeadersPath = displayPath(path, 'http_headers');
    const headerNameOwner = new Map();
    if (isObject(entry.http_headers)) {
      for (const headerName of Object.keys(entry.http_headers)) {
        const lower = headerName.toLowerCase();
        if (!headerNameOwner.has(lower)) headerNameOwner.set(lower, headerName);
      }
    }
    let envHttpHeaders;
    if (hasOwn(entry, 'env_http_headers')) {
      const envHeadersPath = displayPath(path, 'env_http_headers');
      if (!isObject(entry.env_http_headers)) {
        ctx.error('invalid_env_http_headers', envHeadersPath, '"env_http_headers" must be a table mapping header names to environment variable names.');
      } else {
        envHttpHeaders = {};
        for (const [headerName, envName] of Object.entries(entry.env_http_headers)) {
          const valuePath = displayPath(envHeadersPath, headerName);
          const lower = headerName.toLowerCase();
          if (headerNameOwner.has(lower)) {
            ctx.error(
              'duplicate_header_name',
              valuePath,
              `Header "${headerName}" duplicates "${headerNameOwner.get(lower)}" ignoring case across http_headers/env_http_headers.`,
              'Keep only one header per name; remove the duplicate from one table.',
            );
          } else {
            headerNameOwner.set(lower, headerName);
          }
          if (!HEADER_NAME_RE.test(headerName)) {
            ctx.error('invalid_header_name', valuePath, `Header name ${JSON.stringify(headerName)} is not valid.`);
          }
          if (typeof envName !== 'string' || !ENV_NAME_RE.test(envName)) {
            ctx.error('invalid_env_var_name', valuePath, 'Value must be an environment variable name.');
          } else {
            Object.defineProperty(envHttpHeaders, headerName, {
              value: envName,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          }
        }
      }
    }
    const hasAuthHeader = (value) => isObject(value) && Object.keys(value).some((key) => /^authorization$/i.test(key));
    if (bearerTokenEnvVar && (hasAuthHeader(entry.http_headers) || hasAuthHeader(entry.env_http_headers))) {
      ctx.warn('redundant_auth', path, 'Both bearer_token_env_var and an Authorization header are configured; remove one to avoid ambiguous authentication.');
    }
    registerServer(ctx, {
      name,
      url: entry.url,
      urlPath: displayPath(path, 'url'),
      headers: entry.http_headers,
      headersPath: httpHeadersPath,
      variant: 'codex',
      disabled: entry.enabled === false,
      bearerTokenEnvVar,
      envHttpHeaders,
    });
  });
}

// ---------------------------------------------------------------------------
// VS Code (editor-managed servers + portable Copilot mcpServers)
// ---------------------------------------------------------------------------

function validateVscode(root, ctx) {
  let servers;
  let topPath;
  let variant;
  if (isObject(root.servers) && isObject(root.mcpServers)) {
    ctx.error('ambiguous_format', '$', 'File contains both "servers" and "mcpServers". VS Code editor config uses "servers"; portable Copilot config uses "mcpServers".');
    return;
  }
  if (isObject(root.servers)) {
    servers = root.servers;
    topPath = '$.servers';
    variant = 'editor';
  } else if (isObject(root.mcpServers)) {
    servers = root.mcpServers;
    topPath = '$.mcpServers';
    variant = 'portable';
  } else {
    ctx.error('missing_mcp_servers', '$', 'Expected top-level "servers" (.vscode/mcp.json) or "mcpServers" (portable Copilot .mcp.json / mcp-config.json).');
    return;
  }

  const inputIds = new Set();
  const inputDefaults = new Map();
  if (hasOwn(root, 'inputs')) {
    if (variant === 'portable') {
      ctx.warn('inputs_editor_only', '$.inputs', 'Portable Copilot config does not support "inputs"; this is an editor-managed field.');
    }
    if (!Array.isArray(root.inputs)) {
      ctx.error('invalid_inputs', '$.inputs', '"inputs" must be an array.');
    } else {
      root.inputs.forEach((input, index) => {
        const path = `$.inputs[${index}]`;
        if (!isObject(input)) {
          ctx.error('invalid_inputs', path, 'Input definition must be an object.');
          return;
        }
        if (typeof input.id !== 'string' || !input.id) {
          ctx.error('invalid_inputs', displayPath(path, 'id'), 'Input definition needs a non-empty string id.');
          return;
        }
        if (inputIds.has(input.id)) {
          ctx.error('duplicate_input_id', displayPath(path, 'id'), `Duplicate input id "${input.id}".`);
        }
        inputIds.add(input.id);
        if (typeof input.type !== 'string' || !VSCODE_INPUT_TYPES.has(input.type)) {
          ctx.error('invalid_inputs', displayPath(path, 'type'), 'Input definition needs a valid type (promptString, pickString, or command).');
        }
        if (hasOwn(input, 'default')) {
          if (typeof input.default !== 'string') {
            ctx.error('invalid_inputs', displayPath(path, 'default'), 'Input definition "default" must be a string when present.');
          } else {
            inputDefaults.set(input.id, input.default);
          }
        }
      });
    }
  }

  const allowed = new Set(['type', 'url', 'headers', 'tools', 'oauth', 'oauthClientId', 'disabled']);
  const editorOnly = new Set(['envFile', 'dev', 'sandboxEnabled', 'sandbox']);
  eachServer(ctx, servers, topPath, (name, entry, path) => {
    if (hasOwn(entry, 'command')) {
      ctx.error('stdio_target', path, 'This validator targets remote Streamable HTTP servers; this entry looks like stdio.');
      return;
    }
    checkUrlAliases(ctx, entry, path, {
      allowedKeys: allowed,
      hint: 'VS Code uses "type": "http" plus "url" and "headers".',
    });
    if (!hasOwn(entry, 'type')) {
      ctx.error('missing_type', path, 'VS Code HTTP entries require "type": "http".');
    } else if (entry.type === 'sse') {
      ctx.error('unsupported_transport', displayPath(path, 'type'), 'SSE is not Streamable HTTP; use "type": "http" for a Streamable HTTP endpoint.');
    } else if (entry.type !== 'http') {
      ctx.error('invalid_type', displayPath(path, 'type'), 'Expected "type": "http" (invalid value omitted).');
    }
    if ([...editorOnly].some((key) => hasOwn(entry, key))) {
      ctx.warn('editor_only_field', path, 'Editor-only fields (envFile/dev/sandboxEnabled/sandbox) do not apply to remote HTTP servers or portable configs.');
    }
    checkBooleanField(ctx, entry, 'disabled', path);
    checkUnknownKeys(ctx, entry, new Set([...allowed, ...editorOnly]), path);
    if (!hasOwn(entry, 'url')) {
      if (!hasOwn(entry, 'serverUrl') && !hasOwn(entry, 'httpUrl')) {
        ctx.error('missing_url', path, 'Remote server entry is missing "url".');
      }
      return;
    }
    registerServer(ctx, {
      name,
      url: entry.url,
      urlPath: displayPath(path, 'url'),
      headers: entry.headers,
      headersPath: displayPath(path, 'headers'),
      variant,
      disabled: entry.disabled === true,
      inputIds,
      inputDefaults: variant === 'editor' ? inputDefaults : null,
    });
  });
}

// ---------------------------------------------------------------------------
// Windsurf / Devin
// ---------------------------------------------------------------------------

function validateWindsurf(root, ctx) {
  if (!isObject(root.mcpServers)) {
    ctx.error('missing_mcp_servers', '$', 'Expected a top-level "mcpServers" object in mcp_config.json.');
    return;
  }
  const allowed = new Set(['serverUrl', 'url', 'headers', 'disabledTools', 'disabled']);
  eachServer(ctx, root.mcpServers, '$.mcpServers', (name, entry, path) => {
    if (hasOwn(entry, 'command')) {
      ctx.error('stdio_target', path, 'This validator targets remote Streamable HTTP servers; this entry looks like stdio.');
      return;
    }
    checkUrlAliases(ctx, entry, path, {
      allowedKeys: allowed,
      hint: 'Windsurf/Devin remote HTTP entries use "serverUrl" (docs also accept "url").',
    });
    if (hasOwn(entry, 'serverUrl') && hasOwn(entry, 'url') && entry.serverUrl !== entry.url) {
      ctx.error('conflicting_url_keys', path, '"serverUrl" and "url" are both set to different values.');
    }
    const urlKey = hasOwn(entry, 'serverUrl') ? 'serverUrl' : hasOwn(entry, 'url') ? 'url' : null;
    if (!urlKey) {
      if (!hasOwn(entry, 'httpUrl')) {
        ctx.error('missing_url', path, 'Remote server entry needs "serverUrl" (docs also accept "url").');
      }
      return;
    }
    checkBooleanField(ctx, entry, 'disabled', path);
    checkUnknownKeys(ctx, entry, allowed, path);
    registerServer(ctx, {
      name,
      url: entry[urlKey],
      urlPath: displayPath(path, urlKey),
      headers: entry.headers,
      headersPath: displayPath(path, 'headers'),
      variant: 'mcp-config',
      disabled: entry.disabled === true,
    });
  });
}

// ---------------------------------------------------------------------------
// Cline
// ---------------------------------------------------------------------------

function validateCline(root, ctx) {
  if (!isObject(root.mcpServers)) {
    ctx.error('missing_mcp_servers', '$', 'Expected a top-level "mcpServers" object in cline_mcp_settings.json.');
    return;
  }
  const flatAllowed = new Set(['type', 'url', 'headers', 'disabled', 'autoApprove', 'timeout', 'transport']);
  const nestedAllowed = new Set(['transport', 'disabled', 'autoApprove', 'timeout']);
  const transportAllowed = new Set(['type', 'url', 'headers']);

  eachServer(ctx, root.mcpServers, '$.mcpServers', (name, entry, path) => {
    if (hasOwn(entry, 'command')) {
      ctx.error('stdio_target', path, 'This validator targets remote Streamable HTTP servers; this entry looks like stdio.');
      return;
    }
    if (hasOwn(entry, 'transport')) {
      if (hasOwn(entry, 'type') || hasOwn(entry, 'url') || hasOwn(entry, 'headers')) {
        ctx.error('mixed_cline_shapes', path, 'Entry mixes flat fields with nested "transport"; use one shape.');
        return;
      }
      if (!isObject(entry.transport)) {
        ctx.error('invalid_transport', displayPath(path, 'transport'), '"transport" must be an object.');
        return;
      }
      checkUnknownKeys(ctx, entry, nestedAllowed, path);
      checkBooleanField(ctx, entry, 'disabled', path);
      const transport = entry.transport;
      const transportPath = displayPath(path, 'transport');
      checkUnknownKeys(ctx, transport, transportAllowed, transportPath);
      if (transport.type !== 'streamableHttp') {
        ctx.error(
          'invalid_type',
          displayPath(transportPath, 'type'),
          'Nested transport.type must be "streamableHttp" (value omitted).',
          'Cline uses camelCase "streamableHttp"; omitted type defaults to legacy SSE.',
        );
      }
      checkUrlAliases(ctx, transport, transportPath, {
        allowedKeys: transportAllowed,
        hint: 'Cline remote entries use "url" at the same level as "type".',
      });
      if (!hasOwn(transport, 'url')) {
        if (!hasOwn(transport, 'serverUrl') && !hasOwn(transport, 'httpUrl')) {
          ctx.error('missing_url', transportPath, 'Remote transport entry is missing "url".');
        }
        return;
      }
      ctx.note('Cline CLI 3.0.77 writes nested transport {type,url,headers}; official docs show flat entries. Both shapes are accepted.');
      registerServer(ctx, {
        name,
        url: transport.url,
        urlPath: displayPath(transportPath, 'url'),
        headers: transport.headers,
        headersPath: displayPath(transportPath, 'headers'),
        variant: 'nested-transport',
        disabled: entry.disabled === true,
      });
      return;
    }

    checkBooleanField(ctx, entry, 'disabled', path);
    checkUnknownKeys(ctx, entry, flatAllowed, path);
    checkUrlAliases(ctx, entry, path, {
      allowedKeys: flatAllowed,
      hint: 'Cline remote entries use "type": "streamableHttp" plus "url".',
    });
    if (!hasOwn(entry, 'type')) {
      ctx.error(
        'missing_type',
        path,
        'Cline defaults an omitted "type" to legacy SSE for backward compatibility.',
        'Set "type": "streamableHttp" explicitly.',
      );
    } else if (entry.type === 'sse') {
      ctx.error('unsupported_transport', displayPath(path, 'type'), 'SSE is not Streamable HTTP; use "type": "streamableHttp".');
    } else if (entry.type !== 'streamableHttp') {
      ctx.error(
        'invalid_type',
        displayPath(path, 'type'),
        'Cline expects "streamableHttp" (camelCase); invalid value omitted.',
        'Roo Code uses "streamable-http"; Cline docs use "streamableHttp".',
      );
    }
    if (!hasOwn(entry, 'url')) {
      if (!hasOwn(entry, 'serverUrl') && !hasOwn(entry, 'httpUrl')) {
        ctx.error('missing_url', path, 'Remote server entry is missing "url".');
      }
      return;
    }
    registerServer(ctx, {
      name,
      url: entry.url,
      urlPath: displayPath(path, 'url'),
      headers: entry.headers,
      headersPath: displayPath(path, 'headers'),
      variant: 'flat',
      disabled: entry.disabled === true,
    });
  });
}

// ---------------------------------------------------------------------------
// OpenCode (V2)
// ---------------------------------------------------------------------------

function validateOpencode(root, ctx) {
  if (!isObject(root.mcp) || !isObject(root.mcp.servers)) {
    if (isObject(root.mcpServers)) {
      ctx.error(
        'wrong_top_level_key',
        '$',
        'OpenCode V2 does not read "mcpServers".',
        'Put servers under "mcp.servers" with "type": "remote".',
      );
    } else if (isObject(root.mcp) && Object.keys(root.mcp).some((key) => !['timeout', 'servers'].includes(key))) {
      ctx.error(
        'legacy_v1_shape',
        '$.mcp',
        'OpenCode V2 expects server names under "mcp.servers"; placing them directly under "mcp" is the V1 shape.',
        'Move server names into "mcp.servers".',
      );
    } else {
      ctx.error('missing_mcp_servers', '$', 'Expected "mcp.servers.<name>" (OpenCode V2 config).');
    }
    return;
  }

  const allowed = new Set(['type', 'url', 'headers', 'oauth', 'disabled', 'codemode', 'timeout', 'protocol', 'pool']);
  eachServer(ctx, root.mcp.servers, '$.mcp.servers', (name, entry, path) => {
    if (hasOwn(entry, 'command') || entry.type === 'local') {
      ctx.error('stdio_target', path, 'This validator targets remote Streamable HTTP servers; this entry looks like a local stdio server.');
      return;
    }
    if (!hasOwn(entry, 'type')) {
      ctx.error('missing_type', path, 'OpenCode V2 remote servers require "type": "remote".');
    } else if (entry.type !== 'remote') {
      ctx.error('invalid_type', displayPath(path, 'type'), 'OpenCode V2 expects "type": "remote" (invalid value omitted).');
    }
    checkUrlAliases(ctx, entry, path, {
      allowedKeys: allowed,
      hint: 'OpenCode V2 uses mcp.servers.<name> with type: "remote", url and headers.',
    });
    if (!hasOwn(entry, 'url')) {
      if (!hasOwn(entry, 'serverUrl') && !hasOwn(entry, 'httpUrl')) {
        ctx.error('missing_url', path, 'Remote server entry is missing "url".');
      }
      return;
    }
    if (hasOwn(entry, 'enabled')) {
      ctx.error(
        'legacy_enabled_key',
        displayPath(path, 'enabled'),
        'OpenCode V2 does not use "enabled"; it uses "disabled".',
        'Replace "enabled": true with no field, or use "disabled": true to disable the server.',
      );
    }
    if (hasOwn(entry, 'disabled') && typeof entry.disabled !== 'boolean') {
      ctx.error('invalid_field', displayPath(path, 'disabled'), '"disabled" must be a boolean.');
    }
    if (hasOwn(entry, 'oauth') && entry.oauth !== false && !isObject(entry.oauth)) {
      ctx.error('invalid_field', displayPath(path, 'oauth'), '"oauth" must be false or an OAuth options object.');
    }
    if (isObject(entry.headers) && Object.keys(entry.headers).length > 0 && entry.oauth !== false) {
      ctx.warn(
        'oauth_not_disabled',
        path,
        'Headers are configured but "oauth" is not false; OpenCode enables OAuth by default for remote servers.',
        'Set "oauth": false when the server exclusively uses API key or static header auth.',
      );
    }
    checkUnknownKeys(ctx, entry, allowed, path);
    registerServer(ctx, {
      name,
      url: entry.url,
      urlPath: displayPath(path, 'url'),
      headers: entry.headers,
      headersPath: displayPath(path, 'headers'),
      variant: 'opencode-v2',
      disabled: entry.disabled === true,
    });
  });
}

// ---------------------------------------------------------------------------
// Gemini CLI
// ---------------------------------------------------------------------------

function validateGemini(root, ctx) {
  if (!isObject(root.mcpServers)) {
    ctx.error('missing_mcp_servers', '$', 'Expected a top-level "mcpServers" object in Gemini settings.json.');
    return;
  }
  const allowed = new Set([
    'httpUrl',
    'url',
    'type',
    'headers',
    'timeout',
    'trust',
    'includeTools',
    'excludeTools',
    'oauth',
    'authProviderType',
    'targetAudience',
    'targetServiceAccount',
    'description',
  ]);
  eachServer(ctx, root.mcpServers, '$.mcpServers', (name, entry, path) => {
    if (hasOwn(entry, 'command')) {
      ctx.error('stdio_target', path, 'This validator targets remote Streamable HTTP servers; this entry looks like stdio.');
      return;
    }
    if (name.includes('_')) {
      ctx.warn(
        'underscore_server_name',
        path,
        'Gemini CLI docs warn that underscores in MCP server names break policy FQN parsing.',
        'Use hyphens (for example "my-server") instead of underscores.',
      );
    }
    checkUrlAliases(ctx, entry, path, {
      allowedKeys: allowed,
      hint: 'Gemini CLI uses "httpUrl" for Streamable HTTP (docs) or "url" + "type": "http" (CLI 0.74.1).',
    });
    const hasHttpUrl = hasOwn(entry, 'httpUrl');
    const hasUrl = hasOwn(entry, 'url');
    if (hasHttpUrl && hasUrl) {
      ctx.error('conflicting_url_keys', path, 'Entry has both "httpUrl" and "url"; Gemini treats them as different transports.');
      return;
    }
    let urlKey;
    let variant;
    if (hasHttpUrl) {
      if (hasOwn(entry, 'type') && entry.type !== 'http') {
        ctx.error('invalid_type', displayPath(path, 'type'), 'When httpUrl is used, type must be "http" if present (invalid value omitted).');
      }
      urlKey = 'httpUrl';
      variant = 'httpUrl';
    } else if (hasUrl) {
      if (entry.type === 'http') {
        urlKey = 'url';
        variant = 'url-type-http';
        ctx.note('Gemini CLI 0.74.1 `gemini mcp add --transport http` wrote url + type: "http"; docs show httpUrl. Both are accepted by the tested CLI.');
      } else {
        ctx.error(
          'gemini_url_is_sse',
          displayPath(path, 'url'),
          'Gemini CLI treats bare "url" as the legacy SSE transport, not Streamable HTTP.',
          'Use "httpUrl" for Streamable HTTP (or include "type": "http", which Gemini CLI 0.74.1 accepts and writes).',
        );
        return;
      }
    } else {
      if (!hasOwn(entry, 'serverUrl')) {
        ctx.error('missing_url', path, 'Remote server entry needs "httpUrl" (or "url" + "type": "http").');
      }
      return;
    }
    if (hasOwn(entry, 'trust') && typeof entry.trust !== 'boolean') {
      ctx.error('invalid_field', displayPath(path, 'trust'), '"trust" must be a boolean.');
    } else if (entry.trust === true) {
      ctx.warn('trust_bypasses_confirmations', displayPath(path, 'trust'), 'trust: true bypasses all tool call confirmations for this server.');
    }
    if (hasOwn(entry, 'timeout') && (typeof entry.timeout !== 'number' || !Number.isFinite(entry.timeout) || entry.timeout <= 0)) {
      ctx.error('invalid_field', displayPath(path, 'timeout'), '"timeout" must be a positive number of milliseconds.');
    }
    if (hasOwn(entry, 'type') && entry.type === 'sse') {
      ctx.error('unsupported_transport', displayPath(path, 'type'), 'SSE is not Streamable HTTP; use "httpUrl".');
    }
    checkUnknownKeys(ctx, entry, allowed, path);
    registerServer(ctx, {
      name,
      url: entry[urlKey],
      urlPath: displayPath(path, urlKey),
      headers: entry.headers,
      headersPath: displayPath(path, 'headers'),
      variant,
    });
  });
}

const VALIDATORS = {
  cursor: validateCursor,
  'claude-code': validateClaudeCode,
  codex: validateCodex,
  vscode: validateVscode,
  windsurf: validateWindsurf,
  cline: validateCline,
  opencode: validateOpencode,
  gemini: validateGemini,
};

function detectClientFromParsed(root) {
  if (!isObject(root)) return null;
  if (isObject(root.mcp) && isObject(root.mcp.servers)) {
    const entries = Object.values(root.mcp.servers).filter(isObject);
    const looksLikeCursorSettings = entries.some((entry) => (
      entry.type === 'http' || entry.type === 'streamableHttp' || entry.type === 'streamable-http'
    ));
    const looksLikeOpenCode = entries.some((entry) => (
      entry.type === 'remote' || hasOwn(entry, 'oauth') || hasOwn(entry, 'codemode')
    ));
    if (looksLikeCursorSettings && !looksLikeOpenCode) return 'cursor';
    return 'opencode';
  }
  if (isObject(root.mcpServers)) {
    const entries = Object.values(root.mcpServers).filter(isObject);
    if (entries.some((entry) => hasOwn(entry, 'httpUrl'))) return 'gemini';
    if (entries.some((entry) => hasOwn(entry, 'serverUrl'))) return 'windsurf';
    if (entries.some((entry) => entry.type === 'streamableHttp' || hasOwn(entry, 'transport'))) return 'cline';
  }
  if (isObject(root.servers)) return 'vscode';
  return null;
}

export function detectClient({ fileName = '', content = '' } = {}) {
  const normalized = String(fileName).replace(/\\/g, '/').toLowerCase();
  const base = normalized.split('/').pop() || '';
  if (base.endsWith('.toml')) return 'codex';
  if (base.includes('opencode')) return 'opencode';
  if (base.includes('cline')) return 'cline';
  if (base.includes('windsurf') || base.includes('devin')) return 'windsurf';
  if (base.includes('gemini') || normalized.includes('/.gemini/')) return 'gemini';
  if (base.includes('claude')) return 'claude-code';
  if (base.includes('cursor') || normalized.includes('/.cursor/')) return 'cursor';
  if (base.includes('vscode') || normalized.includes('/.vscode/')) return 'vscode';
  if (base.includes('codex')) return 'codex';
  if (base === 'mcp_config.json') return 'windsurf';

  const source = String(content);
  if (source.includes('mcp_servers') && /^\s*\[/m.test(source)) return 'codex';
  try {
    const detected = detectClientFromParsed(parseJsonc(source));
    if (detected) return detected;
  } catch {
    // Fall through to conservative content sniffing for malformed JSON/JSONC.
  }
  if (/"mcp"\s*:\s*\{[^{}]*"servers"\s*:/.test(source)) return 'opencode';
  if (/"httpUrl"\s*:/.test(source)) return 'gemini';
  if (/"serverUrl"\s*:/.test(source)) return 'windsurf';
  if (/"transport"\s*:\s*\{/.test(source)) return 'cline';
  if (/"streamableHttp"/.test(source)) return 'cline';
  if (/"servers"\s*:/.test(source)) return 'vscode';
  return null;
}

export function validateConfig({ client, content, fileName = '<input>' }) {
  const clientMeta = getClient(client);
  const ctx = makeContext(clientMeta, fileName);
  const format = clientMeta.format;
  if (typeof content !== 'string') {
    ctx.error('invalid_input', '$', 'Config content must be a string.');
    return finalize(ctx, format, []);
  }
  if (content.trim() === '') {
    ctx.error('empty_input', '$', `File is empty (0 bytes or whitespace only); expected a ${format.toUpperCase()} config.`);
    return finalize(ctx, format, []);
  }
  let root;
  try {
    root = format === 'toml' ? parseToml(content, { fileName }) : parseJsonc(content, { fileName });
  } catch (error) {
    if (error instanceof ConfigParseError) {
      ctx.error(error.code || 'parse_error', error.path || '$', error.message);
      if (error.line) {
        ctx.errors[ctx.errors.length - 1].line = error.line;
        ctx.errors[ctx.errors.length - 1].column = error.column;
      }
      return finalize(ctx, format, []);
    }
    throw error;
  }
  if (!isObject(root)) {
    ctx.error('invalid_root', '$', 'Config root must be an object/table.');
    return finalize(ctx, format, []);
  }
  VALIDATORS[client](root, ctx);
  if (ctx.errors.length === 0 && ctx.servers.length === 0) {
    ctx.error('no_servers', '$', 'No remote MCP servers found.');
  }
  return finalize(ctx, format, Object.keys(root));
}

function finalize(ctx, format, rootKeys) {
  return {
    schemaVersion: 1,
    client: ctx.client.id,
    clientName: ctx.client.name,
    fileName: ctx.fileName,
    format,
    valid: ctx.errors.length === 0,
    errors: ctx.errors,
    warnings: ctx.warnings,
    notes: ctx.notes,
    servers: ctx.servers,
    rootKeys,
  };
}

export function listClientIds() {
  return CLIENTS.map((client) => client.id);
}
