import { VERSION, getClient } from './clients.mjs';
import { parseJsonc } from './jsonc.mjs';
import { parseToml } from './toml.mjs';
import { validateConfig } from './validate.mjs';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const HEADER_NON_LATIN1_RE = /[^\u0000-\u00ff]/;
const AUTH_HEADER_RE = /(?:^|[-_])(?:authorization|authentication|auth|api[-_]?key|key|token|secret|cookie|password|passcode|credential|session)(?:$|[-_])/i;
const RESERVED_PROBE_HEADERS = new Set(['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version']);
const VISIBLE_ASCII_RE = /^[\x21-\x7e]+$/;
const CONTROL_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const MAX_TOOLS = 1000;
const MAX_PAGES = 20;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export class ProbeInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProbeInputError';
    this.code = 'probe_input_error';
  }
}

export class ConfigProbeError extends Error {
  constructor(message, { validation } = {}) {
    super(message);
    this.name = 'ConfigProbeError';
    this.code = 'config_error';
    this.validation = validation;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateProbeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ProbeInputError('URL must be a non-empty string.');
  }
  if (value !== value.trim()) {
    throw new ProbeInputError('URL must not have leading or trailing whitespace.');
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new ProbeInputError('URL must not contain control characters (value omitted to avoid echoing secrets).');
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new ProbeInputError('URL is not a valid absolute URL (value omitted to avoid echoing secrets).');
  }
  if (parsed.username || parsed.password) {
    throw new ProbeInputError('URL must not contain a username or password.');
  }
  if (parsed.protocol !== 'https:') {
    const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
    if (!(parsed.protocol === 'http:' && local)) {
      throw new ProbeInputError('Probe requires https:// (http:// is allowed only for localhost).');
    }
  }
  return parsed;
}

export function parseHeaderArg(input) {
  if (typeof input !== 'string') {
    throw new ProbeInputError('Header must be a string in "Name: Value" or "Name=Value" form.');
  }
  if (/[\r\n]/.test(input)) {
    throw new ProbeInputError('Header must not contain a line break (value omitted to avoid echoing secrets).');
  }
  if (HEADER_CONTROL_RE.test(input)) {
    throw new ProbeInputError('Header must not contain control characters (value omitted to avoid echoing secrets).');
  }
  const match = /^([^:=]+?)\s*[:=]\s*(.+)$/.exec(input);
  if (!match) {
    throw new ProbeInputError('Header must be in "Name: Value" or "Name=Value" form (value omitted to avoid echoing secrets).');
  }
  const name = match[1].trim();
  const value = match[2];
  if (!HEADER_NAME_RE.test(name)) {
    throw new ProbeInputError(`Header name ${JSON.stringify(name)} is not a valid HTTP token.`);
  }
  if (/[\r\n]/.test(value)) {
    throw new ProbeInputError(`Header ${JSON.stringify(name)} must not contain a line break.`);
  }
  if (HEADER_NON_LATIN1_RE.test(value)) {
    throw new ProbeInputError(`Header ${JSON.stringify(name)} contains characters outside the ISO-8859-1 HTTP header range.`);
  }
  if (value !== value.trim()) {
    throw new ProbeInputError(`Header ${JSON.stringify(name)} must not have leading or trailing whitespace.`);
  }
  return [name, value];
}

function envValue(env, name) {
  if (!Object.prototype.hasOwnProperty.call(env, name) || env[name] === undefined || env[name] === '') {
    throw new ProbeInputError(`Environment variable ${name} is not set or empty; export it or pass --header explicitly.`);
  }
  return String(env[name]);
}

function templatePatternFor(client, variant) {
  if (!client) {
    return /\$\{input:(?<input>[^}]+)\}|\$\{(?<fallbackName>[A-Za-z_][A-Za-z0-9_]*):-(?<fallback>[^}]*)\}|\$\{env:(?<envBraced>[A-Za-z_][A-Za-z0-9_]*)\}|\{env:(?<envBrace>[A-Za-z_][A-Za-z0-9_]*)\}|\$\{(?<braced>[A-Za-z_][A-Za-z0-9_]*)\}|\$(?<bare>[A-Za-z_][A-Za-z0-9_]*)/g;
  }
  if (client === 'cursor' || client === 'windsurf') {
    return /\$\{env:(?<envBraced>[A-Za-z_][A-Za-z0-9_]*)\}/g;
  }
  if (client === 'claude-code' || (client === 'vscode' && variant === 'portable')) {
    return /\$\{(?<fallbackName>[A-Za-z_][A-Za-z0-9_]*):-(?<fallback>[^}]*)\}|\$\{(?<braced>[A-Za-z_][A-Za-z0-9_]*)\}/g;
  }
  if (client === 'vscode') {
    return /\$\{input:(?<input>[^}]+)\}|\$\{env:(?<envBraced>[A-Za-z_][A-Za-z0-9_]*)\}/g;
  }
  if (client === 'opencode') {
    return /\{env:(?<envBrace>[A-Za-z_][A-Za-z0-9_]*)\}/g;
  }
  if (client === 'gemini') {
    return /\$\{(?<braced>[A-Za-z_][A-Za-z0-9_]*)\}|\$(?<bare>[A-Za-z_][A-Za-z0-9_]*)/g;
  }
  return null;
}

export function resolveTemplate(value, env = process.env, { client = null, variant = null, inputs = null } = {}) {
  if (typeof value !== 'string') return value;
  const sourceEnv = env || {};
  const supportsInput = !client || (client === 'vscode' && variant !== 'portable');
  if (/\$\{input:[^}]+\}/.test(value) && !(supportsInput && inputs)) {
    throw new ProbeInputError('Config uses ${input:...}; probe cannot prompt interactively. Pass --header "Authorization: Bearer ..." or replace the input placeholder with a default value.');
  }
  const placeholder = /<YOUR_[A-Z0-9_]+>/i.exec(value);
  if (placeholder) {
    throw new ProbeInputError(`Config still contains placeholder ${placeholder[0]}; replace it before probing.`);
  }
  const pattern = templatePatternFor(client, variant);
  if (!pattern) return value;
  return value.replace(pattern, (...args) => {
    const groups = args.at(-1);
    if (groups.input !== undefined) {
      if (!inputs || !inputs.has(groups.input)) {
        throw new ProbeInputError(`Config input "${groups.input}" has no default value; probe cannot prompt interactively.`);
      }
      return inputs.get(groups.input);
    }
    if (groups.fallbackName !== undefined) {
      return Object.prototype.hasOwnProperty.call(sourceEnv, groups.fallbackName)
        && sourceEnv[groups.fallbackName] !== undefined
        && sourceEnv[groups.fallbackName] !== ''
        ? String(sourceEnv[groups.fallbackName])
        : groups.fallback;
    }
    const name = groups.envBraced ?? groups.envBrace ?? groups.braced ?? groups.bare;
    return envValue(sourceEnv, name);
  });
}

function extractRawServer(client, root, serverName, env, variant) {
  let entry;
  let url;
  let headers;
  let bearerTokenEnvVar;
  let envHttpHeaders;
  let inputs;

  if (client === 'cursor') {
    entry = isObject(root.mcpServers) ? root.mcpServers[serverName] : root.mcp?.servers?.[serverName];
    url = entry?.url;
    headers = entry?.headers;
  } else if (client === 'claude-code') {
    entry = root.mcpServers?.[serverName];
    url = entry?.url;
    headers = entry?.headers;
  } else if (client === 'codex') {
    entry = root.mcp_servers?.[serverName];
    url = entry?.url;
    headers = entry?.http_headers;
    bearerTokenEnvVar = entry?.bearer_token_env_var;
    envHttpHeaders = entry?.env_http_headers;
  } else if (client === 'vscode') {
    entry = root.servers?.[serverName] ?? root.mcpServers?.[serverName];
    url = entry?.url;
    headers = entry?.headers;
    if (Array.isArray(root.inputs)) {
      inputs = new Map();
      for (const input of root.inputs) {
        if (isObject(input) && typeof input.id === 'string' && typeof input.default === 'string') {
          inputs.set(input.id, input.default);
        }
      }
    }
  } else if (client === 'windsurf') {
    entry = root.mcpServers?.[serverName];
    url = entry?.serverUrl ?? entry?.url;
    headers = entry?.headers;
  } else if (client === 'cline') {
    entry = root.mcpServers?.[serverName];
    url = isObject(entry?.transport) ? entry.transport.url : entry?.url;
    headers = isObject(entry?.transport) ? entry.transport.headers : entry?.headers;
  } else if (client === 'opencode') {
    entry = root.mcp?.servers?.[serverName];
    url = entry?.url;
    headers = entry?.headers;
  } else if (client === 'gemini') {
    entry = root.mcpServers?.[serverName];
    url = entry?.httpUrl ?? entry?.url;
    headers = entry?.headers;
  }

  if (typeof url !== 'string') {
    throw new ProbeInputError(`Could not read URL for server "${serverName}" from the ${client} config.`);
  }
  if (isObject(entry) && (entry.headersHelper || entry.http_headers_helper)) {
    throw new ProbeInputError(`${client} config uses a local header helper; probe does not execute helper commands. Pass --header explicitly or test in the client.`);
  }
  const templateOptions = { client, variant, inputs };
  const resolvedUrl = resolveTemplate(url, env, templateOptions);
  const resolvedHeaders = Object.create(null);
  if (isObject(headers)) {
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value !== 'string') continue;
      resolvedHeaders[name] = resolveTemplate(value, env, templateOptions);
    }
  }
  if (envHttpHeaders && isObject(envHttpHeaders)) {
    for (const [name, envName] of Object.entries(envHttpHeaders)) {
      if (typeof envName === 'string') resolvedHeaders[name] = envValue(env, envName);
    }
  }
  if (typeof bearerTokenEnvVar === 'string') {
    const hasAuthorization = Object.keys(resolvedHeaders).some((name) => /^authorization$/i.test(name));
    if (!hasAuthorization) {
      resolvedHeaders.Authorization = `Bearer ${envValue(env, bearerTokenEnvVar)}`;
    }
  }
  return { url: resolvedUrl, headers: resolvedHeaders };
}

export function loadProbeTargetFromConfig({ client, content, fileName = '<input>', serverName, env = process.env }) {
  const validation = validateConfig({ client, content, fileName });
  if (!validation.valid) {
    const summary = validation.errors.map((error) => `${error.code} at ${error.path}: ${error.message}`).join('; ');
    throw new ConfigProbeError(`Config is not valid for ${client}: ${summary}`, { validation });
  }
  const names = validation.servers.map((server) => server.name);
  if (names.length === 0) {
    throw new ConfigProbeError(`Config has no remote servers for ${client}.`, { validation });
  }
  let selected = serverName;
  if (!selected) {
    if (names.length > 1) {
      throw new ProbeInputError(`Config contains multiple servers (${names.join(', ')}); pass --server <name>.`);
    }
    selected = names[0];
  }
  if (!names.includes(selected)) {
    throw new ProbeInputError(`Server "${selected}" not found in config. Available: ${names.join(', ')}`);
  }
  const selectedMeta = validation.servers.find((server) => server.name === selected);
  if (selectedMeta?.disabled) {
    throw new ProbeInputError(`Server "${selected}" is disabled in config; enable it before probing.`);
  }
  const meta = getClient(client);
  const root = meta.format === 'toml' ? parseToml(content, { fileName }) : parseJsonc(content, { fileName });
  const raw = extractRawServer(client, root, selected, env, selectedMeta?.variant);
  const parsedUrl = validateProbeUrl(raw.url);
  return { serverName: selected, url: parsedUrl.toString(), headers: raw.headers, validation };
}

function collectSecrets(headers, url = null) {
  const secrets = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0) secrets.add(value);
  };
  if (isObject(headers)) {
    for (const [, value] of Object.entries(headers)) {
      if (typeof value !== 'string' || !value) continue;
      add(value);
      const bearer = /^Bearer\s+(.+)$/i.exec(value);
      if (bearer && bearer[1]) add(bearer[1]);
    }
  }
  if (url) {
    try {
      const parsed = url instanceof URL ? url : new URL(String(url));
      for (const [name, value] of parsed.searchParams) {
        if (!value) continue;
        add(value);
        add(encodeURIComponent(value));
        add(`${name}=${value}`);
      }
      add(parsed.search);
    } catch {
      // Invalid URLs are rejected before any request is made.
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

function redactSensitiveText(text, secrets = []) {
  let output = String(text ?? '');
  for (const secret of secrets) {
    if (secret) output = output.split(secret).join('<redacted>');
  }
  return output.replace(/Bearer\s+(?!(?:token|required|authentication|auth)\b)[A-Za-z0-9._~+\/-]{6,}/gi, 'Bearer <redacted>');
}

function sanitizeControlText(text) {
  const escapes = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };
  return String(text ?? '').replace(CONTROL_TEXT_RE, (ch) => (
    escapes[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  ));
}

function redactBodySnippet(text, secrets = []) {
  return redactSensitiveText(text, secrets)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

const MAX_SCRUB_DEPTH = 64;

function scrubValue(value, secrets, { scrubKeys = false, depth = 0 } = {}) {
  if (typeof value === 'string') return sanitizeControlText(redactSensitiveText(value, secrets));
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return secrets.includes(String(value)) ? '<redacted>' : value;
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_SCRUB_DEPTH) return '<truncated>';
    return value.map((item) => scrubValue(item, secrets, { scrubKeys, depth: depth + 1 }));
  }
  if (isObject(value)) {
    if (depth >= MAX_SCRUB_DEPTH) return '<truncated>';
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      const cleanKey = scrubKeys ? sanitizeControlText(redactSensitiveText(key, secrets)) : sanitizeControlText(key);
      Object.defineProperty(output, cleanKey, {
        value: scrubValue(item, secrets, { scrubKeys, depth: depth + 1 }),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return output;
  }
  return value;
}

function scrubProbeResult(result, secrets) {
  const text = (value) => (
    typeof value === 'string' ? sanitizeControlText(redactSensitiveText(value, secrets)) : value
  );
  const summary = result.toolsList?.summary;
  return {
    ...result,
    url: text(result.url),
    cloudflare: { ...result.cloudflare },
    initialize: result.initialize ? {
      ...result.initialize,
      contentType: text(result.initialize.contentType),
      protocolVersion: text(result.initialize.protocolVersion),
      serverInfo: isObject(result.initialize.serverInfo)
        ? scrubValue(result.initialize.serverInfo, secrets, { scrubKeys: true })
        : result.initialize.serverInfo,
      capabilities: Array.isArray(result.initialize.capabilities) ? result.initialize.capabilities.map(text) : result.initialize.capabilities,
    } : null,
    initialized: result.initialized ? { ...result.initialized } : null,
    toolsList: result.toolsList ? {
      ...result.toolsList,
      contentType: text(result.toolsList.contentType),
      summary: summary ? {
        ...summary,
        issues: Array.isArray(summary.issues)
          ? summary.issues.map((issue) => ({
            ...issue,
            tool: text(issue.tool),
            message: text(issue.message),
          }))
          : summary.issues,
      } : summary,
    } : null,
    error: result.error ? {
      ...result.error,
      message: text(result.error.message),
      ...(typeof result.error.wwwAuthenticate === 'string' ? { wwwAuthenticate: text(result.error.wwwAuthenticate) } : {}),
    } : null,
  };
}

function isCloudflare(headers) {
  const server = (headers.get('server') || '').toLowerCase();
  return server.includes('cloudflare') || headers.has('cf-ray') || headers.has('cf-mitigated');
}

function isChallengeResponse(status, headers, body, contentType) {
  const cfMitigated = (headers.get('cf-mitigated') || '').toLowerCase();
  if (cfMitigated.includes('challenge')) return true;
  if (![403, 429, 503].includes(status)) return false;
  const lowerBody = body.toLowerCase();
  const html = contentType.includes('text/html');
  if (html && (lowerBody.includes('cloudflare') || lowerBody.includes('challenge-platform') || lowerBody.includes('just a moment'))) {
    return true;
  }
  return headers.has('cf-ray') && html && cfMitigated !== '';
}

function classifyHttpFailure({ stage, status, headers, body, hadAuth, secrets = [] }) {
  const contentType = (headers.get('content-type') || '').toLowerCase();
  const snippet = redactBodySnippet(body, secrets);
  const wwwAuthenticate = headers.get('www-authenticate') || undefined;
  const base = {
    code: 'http_error',
    stage,
    message: `HTTP ${status}${snippet ? `: ${snippet}` : ''}`,
    httpStatus: status,
  };
  if (wwwAuthenticate) base.wwwAuthenticate = wwwAuthenticate;
  if (isChallengeResponse(status, headers, body, contentType)) {
    return {
      ...base,
      code: 'cloudflare_challenge',
      message: `Cloudflare challenge/block page returned (HTTP ${status}).`,
      hint: 'Bot Fight Mode challenges non-browser MCP clients and cannot be skipped with WAF rules; disable it or use Super Bot Fight Mode with a skip rule for /mcp and /.well-known/oauth-*.',
    };
  }
  if (status >= 300 && status < 400) {
    return {
      ...base,
      code: 'redirect_not_followed',
      message: `HTTP ${status}: redirect not followed (credentials are not forwarded).`,
      hint: 'Use the final endpoint URL directly; the probe does not follow redirects to avoid forwarding headers to another origin.',
    };
  }
  if (status === 401) {
    return {
      ...base,
      code: hadAuth ? 'auth_rejected' : 'auth_required',
      message: hadAuth ? `HTTP 401: token was rejected${snippet ? ` (${snippet})` : ''}` : `HTTP 401: authentication required${snippet ? ` (${snippet})` : ''}`,
      hint: hadAuth ? 'Check the token/header value and its expiry.' : 'Pass the token with --header "Authorization: Bearer ..." or probe from a config with the env variable set.',
    };
  }
  if (status === 403) {
    return { ...base, code: 'forbidden', message: `HTTP 403: forbidden${snippet ? ` (${snippet})` : ''}` };
  }
  if (status === 404 || status === 405) {
    return {
      ...base,
      code: 'wrong_endpoint_or_transport',
      hint: 'Check the path (often /mcp) and confirm the server supports Streamable HTTP (POST with Accept: application/json, text/event-stream).',
    };
  }
  if (status === 406) {
    return {
      ...base,
      code: 'accept_header_rejected',
      hint: 'Streamable HTTP requires the client to accept both application/json and text/event-stream. The probe already sends both; the server or proxy is rejecting them.',
    };
  }
  if (status === 429) {
    return { ...base, code: 'rate_limited', hint: 'Rate limit or WAF throttling; retry later or check the proxy rules.' };
  }
  if (status >= 500) {
    return { ...base, code: 'server_error', hint: 'Check the MCP server logs and proxy timeout.' };
  }
  return base;
}

function isTimeoutError(error) {
  return error && (error.name === 'TimeoutError' || error.name === 'AbortError' || error.code === 'ABORT_ERR');
}



function parseSseMessages(text) {
  const messages = [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n\n+/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (!dataLines.length) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      // Ignore non-JSON SSE data lines.
    }
  }
  return messages;
}

function parseRpcResponse({ status, headers, body }, secrets = []) {
  const contentType = (headers.get('content-type') || '').toLowerCase();
  const text = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body;
  if (contentType.includes('text/event-stream')) {
    const messages = parseSseMessages(text);
    if (!messages.length) {
      return { error: { code: 'invalid_mcp_response', message: 'SSE response contained no JSON-RPC message.' } };
    }
    return { messages };
  }
  const trimmed = text.trim();
  if (contentType.includes('application/json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      return { messages: Array.isArray(parsed) ? parsed : [parsed] };
    } catch (error) {
      return {
        error: {
          code: 'invalid_mcp_response',
          message: `Response declared JSON but did not parse: ${redactBodySnippet(body, secrets) || error.message}`,
        },
      };
    }
  }
  return {
    error: {
      code: 'invalid_mcp_response',
      message: `Unexpected Content-Type ${JSON.stringify(contentType || '(missing)')} (HTTP ${status}).`,
    },
  };
}

function findRpcResponse(messages, id) {
  return messages.find((message) => isObject(message) && message.id === id && (hasOwn(message, 'result') || hasOwn(message, 'error')));
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

async function readResponseText(response, limitBytes) {
  const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > limitBytes) return { tooLarge: true };
    return { text };
  }
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  return { text: new TextDecoder('utf-8').decode(Buffer.concat(chunks, total)) };
}

async function postJson({ fetchImpl, url, headers, body, timeoutMs, stage, hadAuth }) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutError = new Error(`Request timed out after ${timeoutMs} ms`);
    timeoutError.name = 'TimeoutError';
    controller.abort(timeoutError);
  }, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        ...headers,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: controller.signal,
    });
    const bodyResult = await readResponseText(response, MAX_RESPONSE_BYTES);
    if (bodyResult.tooLarge) {
      return {
        ok: false,
        stage,
        error: {
          code: 'response_too_large',
          stage,
          message: `Response body exceeded the ${MAX_RESPONSE_BYTES}-byte probe limit.`,
          httpStatus: response.status,
        },
      };
    }
    const text = bodyResult.text;
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    return {
      ok: true,
      response,
      status: response.status,
      headers: response.headers,
      body: text,
      contentType,
    };
  } catch (error) {
    if (timedOut || isTimeoutError(error)) {
      return {
        ok: false,
        stage,
        error: { code: 'timeout', stage, message: `Request timed out after ${timeoutMs} ms.` },
      };
    }
    return {
      ok: false,
      stage,
      error: { code: 'network_error', stage, message: `Network error: ${error?.cause?.message || error?.message || String(error)}` },
    };
  } finally {
    clearTimeout(timer);
  }
}

function summarizeTools(tools) {
  const fields = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
  const summary = {
    total: tools.length,
    annotated: 0,
    missingAnnotations: 0,
    invalidAnnotations: 0,
    title: 0,
    readOnlyHint: { true: 0, false: 0, missing: 0, invalid: 0 },
    destructiveHint: { true: 0, false: 0, missing: 0, invalid: 0 },
    idempotentHint: { true: 0, false: 0, missing: 0, invalid: 0 },
    openWorldHint: { true: 0, false: 0, missing: 0, invalid: 0 },
    issues: [],
  };
  const addIssue = (tool, message) => {
    if (summary.issues.length < 20) summary.issues.push({ tool, message });
  };
  const countMissingAnnotations = () => {
    summary.missingAnnotations += 1;
    for (const field of fields) summary[field].missing += 1;
  };
  for (const tool of tools) {
    const toolObject = isObject(tool);
    const hasName = toolObject && typeof tool.name === 'string';
    const displayName = hasName ? tool.name : String(toolObject ? (tool.name ?? '(unnamed)') : '(unnamed)');
    if (!hasName) addIssue(displayName, 'Tool entry has no string name.');
    if (!toolObject || !hasOwn(tool, 'annotations')) {
      countMissingAnnotations();
      if (hasName) addIssue(tool.name, 'annotations object is missing.');
      continue;
    }
    if (!isObject(tool.annotations)) {
      summary.invalidAnnotations += 1;
      for (const field of fields) summary[field].invalid += 1;
      addIssue(tool.name, `annotations is ${typeof tool.annotations}, expected an object.`);
      continue;
    }
    summary.annotated += 1;
    if (typeof tool.annotations.title === 'string') summary.title += 1;
    for (const field of fields) {
      if (!hasOwn(tool.annotations, field)) {
        summary[field].missing += 1;
        continue;
      }
      const value = tool.annotations[field];
      if (typeof value !== 'boolean') {
        summary[field].invalid += 1;
        addIssue(tool.name, `annotations.${field} is ${typeof value}, expected boolean.`);
      } else if (value) {
        summary[field].true += 1;
      } else {
        summary[field].false += 1;
      }
    }
  }
  return summary;
}

async function probeMcpInternal({
  url,
  headers = {},
  timeoutMs = 15000,
  protocolVersion = DEFAULT_PROTOCOL_VERSION,
  fetchImpl = globalThis.fetch,
} = {}) {
  const started = Date.now();
  const parsedUrl = validateProbeUrl(url);
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ProbeInputError(`timeoutMs must be a positive finite number no greater than ${MAX_TIMEOUT_MS}.`);
  }
  if (typeof protocolVersion !== 'string' || !VISIBLE_ASCII_RE.test(protocolVersion)) {
    throw new ProbeInputError('protocolVersion must be a non-empty printable ASCII string.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new ProbeInputError('No fetch implementation available (Node 20+ is required).');
  }
  if (!isObject(headers)) {
    throw new ProbeInputError('headers must be an object mapping header names to string values.');
  }
  const cleanHeaders = Object.create(null);
  const seenHeaderNames = new Set();
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_RE.test(name)) throw new ProbeInputError(`Invalid header name ${JSON.stringify(name)}.`);
    if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new ProbeInputError(`Invalid value for header ${JSON.stringify(name)}.`);
    if (HEADER_CONTROL_RE.test(value)) throw new ProbeInputError(`Header ${JSON.stringify(name)} contains invalid control characters.`);
    if (HEADER_NON_LATIN1_RE.test(value)) throw new ProbeInputError(`Header ${JSON.stringify(name)} contains characters outside the ISO-8859-1 HTTP header range.`);
    if (value !== value.trim()) throw new ProbeInputError(`Header ${JSON.stringify(name)} must not have leading or trailing whitespace.`);
    const lowerName = name.toLowerCase();
    if (seenHeaderNames.has(lowerName)) {
      throw new ProbeInputError(`Header ${JSON.stringify(name)} duplicates another header ignoring case.`);
    }
    if (RESERVED_PROBE_HEADERS.has(lowerName)) {
      throw new ProbeInputError(`Header ${JSON.stringify(name)} is managed by the probe and cannot be set explicitly.`);
    }
    seenHeaderNames.add(lowerName);
    cleanHeaders[name] = value;
  }
  const secrets = collectSecrets(cleanHeaders, parsedUrl);
  const hadAuth = Object.keys(cleanHeaders).some((name) => AUTH_HEADER_RE.test(name));
  const headerNames = Object.keys(cleanHeaders);
  const result = {
    schemaVersion: 1,
    ok: false,
    url: `${parsedUrl.origin}${parsedUrl.pathname}`,
    urlHadQuery: Boolean(parsedUrl.search),
    authHeaderSent: hadAuth,
    headerNames,
    cloudflare: { detected: false, challenge: false },
    initialize: null,
    initialized: null,
    toolsList: null,
    error: null,
    durationMs: 0,
  };

  const initBody = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'remote-mcp-configs', version: VERSION },
    },
  };
  const observeCloudflare = (response) => {
    if (isCloudflare(response.headers)) result.cloudflare.detected = true;
    if (isChallengeResponse(response.status, response.headers, response.body, response.contentType)) {
      result.cloudflare.challenge = true;
    }
  };
  const first = await postJson({ fetchImpl, url: parsedUrl.toString(), headers: cleanHeaders, body: initBody, timeoutMs, stage: 'initialize', hadAuth });
  if (!first.ok) {
    result.error = first.error;
    result.durationMs = Date.now() - started;
    return result;
  }
  observeCloudflare(first);
  const cfDetected = result.cloudflare.detected;
  if (first.status < 200 || first.status >= 300) {
    result.error = classifyHttpFailure({ stage: 'initialize', status: first.status, headers: first.headers, body: first.body, hadAuth, secrets });
    result.durationMs = Date.now() - started;
    return result;
  }
  if (cfDetected && (first.contentType.includes('text/html') || isChallengeResponse(first.status, first.headers, first.body, first.contentType))) {
    if (isChallengeResponse(first.status, first.headers, first.body, first.contentType)) {
      result.cloudflare.challenge = true;
      result.error = {
        code: 'cloudflare_challenge',
        stage: 'initialize',
        message: `Cloudflare challenge page returned instead of MCP JSON (HTTP ${first.status}).`,
        hint: 'Disable Bot Fight Mode for this hostname or use Super Bot Fight Mode with a skip rule for /mcp and /.well-known/oauth-*.',
      };
      result.durationMs = Date.now() - started;
      return result;
    }
  }
  const parsedInit = parseRpcResponse(first, secrets);
  if (parsedInit.error) {
    result.error = { ...parsedInit.error, stage: 'initialize' };
    result.durationMs = Date.now() - started;
    return result;
  }
  const initResponse = findRpcResponse(parsedInit.messages, 1);
  if (!initResponse) {
    result.error = { code: 'invalid_mcp_response', stage: 'initialize', message: 'No JSON-RPC response with id 1 in initialize reply.' };
    result.durationMs = Date.now() - started;
    return result;
  }
  if (initResponse.error) {
    result.error = {
      code: 'jsonrpc_error',
      stage: 'initialize',
      message: `Server returned JSON-RPC error ${initResponse.error.code}: ${initResponse.error.message || ''}`.trim(),
    };
    result.durationMs = Date.now() - started;
    return result;
  }
  if (!isObject(initResponse.result)) {
    result.error = { code: 'invalid_mcp_response', stage: 'initialize', message: 'initialize result is not an object.' };
    result.durationMs = Date.now() - started;
    return result;
  }
  let negotiated = protocolVersion;
  if (hasOwn(initResponse.result, 'protocolVersion')) {
    const serverProtocolVersion = initResponse.result.protocolVersion;
    if (typeof serverProtocolVersion !== 'string' || !VISIBLE_ASCII_RE.test(serverProtocolVersion)) {
      result.error = { code: 'invalid_mcp_response', stage: 'initialize', message: 'initialize result protocolVersion must be a non-empty printable ASCII string.' };
      result.durationMs = Date.now() - started;
      return result;
    }
    negotiated = serverProtocolVersion;
  }
  const sessionId = first.headers.get('mcp-session-id') || null;
  result.initialize = {
    ok: true,
    httpStatus: first.status,
    contentType: first.contentType,
    protocolVersion: negotiated,
    serverInfo: isObject(initResponse.result.serverInfo) ? initResponse.result.serverInfo : null,
    sessionIdReturned: Boolean(sessionId),
    capabilities: isObject(initResponse.result.capabilities) ? Object.keys(initResponse.result.capabilities) : [],
  };
  const followHeaders = { ...cleanHeaders };
  if (sessionId) followHeaders['MCP-Session-Id'] = sessionId;
  followHeaders['MCP-Protocol-Version'] = negotiated;

  const initializedBody = { jsonrpc: '2.0', method: 'notifications/initialized' };
  const second = await postJson({ fetchImpl, url: parsedUrl.toString(), headers: followHeaders, body: initializedBody, timeoutMs, stage: 'initialized', hadAuth });
  if (!second.ok) {
    result.error = second.error;
    result.durationMs = Date.now() - started;
    return result;
  }
  observeCloudflare(second);
  if (second.status < 200 || second.status >= 300) {
    result.error = classifyHttpFailure({ stage: 'initialized', status: second.status, headers: second.headers, body: second.body, hadAuth, secrets });
    result.durationMs = Date.now() - started;
    return result;
  }
  result.initialized = { ok: true, httpStatus: second.status };

  const tools = [];
  let cursor;
  let pages = 0;
  let firstToolsStatus = null;
  let firstToolsContentType = null;
  let toolsJsonRpcError = null;
  let truncated = false;
  while (true) {
    const requestId = 2 + pages;
    const params = cursor ? { cursor } : {};
    const pageResponse = await postJson({
      fetchImpl,
      url: parsedUrl.toString(),
      headers: followHeaders,
      body: { jsonrpc: '2.0', id: requestId, method: 'tools/list', params },
      timeoutMs,
      stage: 'tools/list',
      hadAuth,
    });
    if (!pageResponse.ok) {
      result.error = pageResponse.error;
      result.durationMs = Date.now() - started;
      return result;
    }
    observeCloudflare(pageResponse);
    if (pages === 0) {
      firstToolsStatus = pageResponse.status;
      firstToolsContentType = pageResponse.contentType;
    }
    if (pageResponse.status < 200 || pageResponse.status >= 300) {
      result.error = classifyHttpFailure({ stage: 'tools/list', status: pageResponse.status, headers: pageResponse.headers, body: pageResponse.body, hadAuth, secrets });
      result.durationMs = Date.now() - started;
      return result;
    }
    const parsedPage = parseRpcResponse(pageResponse, secrets);
    if (parsedPage.error) {
      result.error = { ...parsedPage.error, stage: 'tools/list' };
      result.durationMs = Date.now() - started;
      return result;
    }
    const rpc = findRpcResponse(parsedPage.messages, requestId);
    if (!rpc) {
      result.error = { code: 'invalid_mcp_response', stage: 'tools/list', message: `No JSON-RPC response with id ${requestId} in tools/list reply.` };
      result.durationMs = Date.now() - started;
      return result;
    }
    if (rpc.error) {
      toolsJsonRpcError = rpc.error;
      break;
    }
    if (!isObject(rpc.result) || !Array.isArray(rpc.result.tools)) {
      result.error = { code: 'invalid_mcp_response', stage: 'tools/list', message: 'tools/list result.tools is not an array.' };
      result.durationMs = Date.now() - started;
      return result;
    }
    pages += 1;
    for (const tool of rpc.result.tools) {
      if (tools.length >= MAX_TOOLS) {
        truncated = true;
        break;
      }
      tools.push(tool);
    }
    const nextCursor = typeof rpc.result.nextCursor === 'string' && rpc.result.nextCursor ? rpc.result.nextCursor : null;
    if (!nextCursor) break;
    if (pages >= MAX_PAGES || tools.length >= MAX_TOOLS) {
      truncated = true;
      break;
    }
    cursor = nextCursor;
  }
  if (toolsJsonRpcError) {
    const noToolsCapability = !result.initialize.capabilities.includes('tools');
    if (noToolsCapability && toolsJsonRpcError.code === -32601) {
      result.toolsList = { ok: true, skipped: true, truncated: false, httpStatus: firstToolsStatus, contentType: firstToolsContentType, pages, summary: null };
      result.ok = true;
      result.durationMs = Date.now() - started;
      return result;
    }
    result.error = {
      code: 'jsonrpc_error',
      stage: 'tools/list',
      message: `Server returned JSON-RPC error ${toolsJsonRpcError.code}: ${toolsJsonRpcError.message || ''}`.trim(),
    };
    result.durationMs = Date.now() - started;
    return result;
  }
  result.toolsList = {
    ok: true,
    skipped: false,
    truncated,
    httpStatus: firstToolsStatus,
    contentType: firstToolsContentType,
    pages,
    summary: summarizeTools(tools),
  };
  result.ok = true;
  result.durationMs = Date.now() - started;
  return result;
}

export async function probeMcp(options = {}) {
  const normalizedOptions = isObject(options) ? options : {};
  const secrets = collectSecrets(normalizedOptions.headers ?? {}, normalizedOptions.url ?? null);
  const result = await probeMcpInternal(normalizedOptions);
  return scrubProbeResult(result, secrets);
}
