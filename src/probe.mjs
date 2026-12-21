import { VERSION, getClient } from './clients.mjs';
import { parseJsonc } from './jsonc.mjs';
import { parseToml } from './toml.mjs';
import { validateConfig } from './validate.mjs';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const MAX_TOOLS = 1000;
const MAX_PAGES = 20;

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

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function validateProbeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ProbeInputError('URL must be a non-empty string.');
  }
  if (value !== value.trim()) {
    throw new ProbeInputError('URL must not have leading or trailing whitespace.');
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new ProbeInputError(`URL ${JSON.stringify(value)} is not a valid absolute URL.`);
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
  const match = /^([^:=]+?)\s*[:=]\s*(.+)$/.exec(input);
  if (!match) {
    throw new ProbeInputError(`Header ${JSON.stringify(input)} must be in "Name: Value" or "Name=Value" form.`);
  }
  const name = match[1].trim();
  const value = match[2];
  if (!HEADER_NAME_RE.test(name)) {
    throw new ProbeInputError(`Header name ${JSON.stringify(name)} is not a valid HTTP token.`);
  }
  if (/[\r\n]/.test(value)) {
    throw new ProbeInputError(`Header ${JSON.stringify(name)} must not contain a line break.`);
  }
  return [name, value];
}

function envValue(env, name) {
  if (!Object.prototype.hasOwnProperty.call(env, name) || env[name] === undefined || env[name] === '') {
    throw new ProbeInputError(`Environment variable ${name} is not set or empty; export it or pass --header explicitly.`);
  }
  return String(env[name]);
}

export function resolveTemplate(value, env = process.env) {
  if (typeof value !== 'string') return value;
  let result = value;
  if (/\$\{input:([^}]+)\}/.test(result)) {
    throw new ProbeInputError('Config uses ${input:...}; probe cannot prompt interactively. Pass --header "Authorization: Bearer ..." or replace the input placeholder with a default value.');
  }
  result = result.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*):-([^}]*)\}/g, (_, name, fallback) => (
    Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined && env[name] !== '' ? String(env[name]) : fallback
  ));
  result = result.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => envValue(env, name));
  result = result.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => envValue(env, name));
  result = result.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => envValue(env, name));
  result = result.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, name) => envValue(env, name));
  if (/<YOUR_[A-Z0-9_]+>/i.test(result)) {
    const placeholder = /<YOUR_[A-Z0-9_]+>/i.exec(result)[0];
    throw new ProbeInputError(`Config still contains placeholder ${placeholder}; replace it before probing.`);
  }
  return result;
}

function extractRawServer(client, root, serverName, env) {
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
  let resolvedUrl = resolveTemplate(url, env);
  if (inputs) {
    resolvedUrl = resolvedUrl.replace(/\$\{input:([^}]+)\}/g, (_, id) => {
      if (!inputs.has(id)) {
        throw new ProbeInputError(`Config input "${id}" has no default value; probe cannot prompt interactively.`);
      }
      return inputs.get(id);
    });
  }
  const resolvedHeaders = {};
  if (isObject(headers)) {
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value !== 'string') continue;
      let resolved = value;
      if (inputs) {
        resolved = resolved.replace(/\$\{input:([^}]+)\}/g, (_, id) => {
          if (!inputs.has(id)) {
            throw new ProbeInputError(`Config input "${id}" has no default value; probe cannot prompt interactively.`);
          }
          return inputs.get(id);
        });
      }
      resolvedHeaders[name] = resolveTemplate(resolved, env);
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
  const meta = getClient(client);
  const root = meta.format === 'toml' ? parseToml(content, { fileName }) : parseJsonc(content, { fileName });
  const raw = extractRawServer(client, root, selected, env);
  const parsedUrl = validateProbeUrl(raw.url);
  return { serverName: selected, url: parsedUrl.toString(), headers: raw.headers, validation };
}

function redactBodySnippet(text) {
  return String(text || '')
    .replace(/Bearer\s+(?!(?:token|required|authentication|auth)\b)[A-Za-z0-9._~+\/-]{6,}/gi, 'Bearer <redacted>')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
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

function classifyHttpFailure({ stage, status, headers, body, hadAuth }) {
  const contentType = (headers.get('content-type') || '').toLowerCase();
  const snippet = redactBodySnippet(body);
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

function parseRpcResponse({ status, headers, body }) {
  const contentType = (headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    const messages = parseSseMessages(body);
    if (!messages.length) {
      return { error: { code: 'invalid_mcp_response', message: 'SSE response contained no JSON-RPC message.' } };
    }
    return { messages };
  }
  if (contentType.includes('application/json') || body.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(body);
      return { messages: Array.isArray(parsed) ? parsed : [parsed] };
    } catch (error) {
      return {
        error: {
          code: 'invalid_mcp_response',
          message: `Response declared JSON but did not parse: ${redactBodySnippet(body) || error.message}`,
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
      signal: controller.signal,
    });
    const text = await response.text();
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
  for (const tool of tools) {
    if (!isObject(tool) || typeof tool.name !== 'string') {
      addIssue(String(tool?.name ?? '(unnamed)'), 'Tool entry has no string name.');
      continue;
    }
    if (!isObject(tool.annotations)) {
      summary.missingAnnotations += 1;
      for (const field of fields) summary[field].missing += 1;
      addIssue(tool.name, 'annotations object is missing.');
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

export async function probeMcp({
  url,
  headers = {},
  timeoutMs = 15000,
  protocolVersion = DEFAULT_PROTOCOL_VERSION,
  fetchImpl = globalThis.fetch,
}) {
  const started = Date.now();
  const parsedUrl = validateProbeUrl(url);
  if (typeof fetchImpl !== 'function') {
    throw new ProbeInputError('No fetch implementation available (Node 20+ is required).');
  }
  const cleanHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_RE.test(name)) throw new ProbeInputError(`Invalid header name ${JSON.stringify(name)}.`);
    if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new ProbeInputError(`Invalid value for header ${JSON.stringify(name)}.`);
    cleanHeaders[name] = value;
  }
  const hadAuth = Object.keys(cleanHeaders).some((name) => /^authorization$/i.test(name)) || Object.keys(cleanHeaders).some((name) => /^x-api-key$/i.test(name));
  const headerNames = Object.keys(cleanHeaders);
  const result = {
    schemaVersion: 1,
    ok: false,
    url: parsedUrl.toString(),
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
  const first = await postJson({ fetchImpl, url: parsedUrl.toString(), headers: cleanHeaders, body: initBody, timeoutMs, stage: 'initialize', hadAuth });
  if (!first.ok) {
    result.error = first.error;
    result.durationMs = Date.now() - started;
    return result;
  }
  const cfDetected = isCloudflare(first.headers);
  result.cloudflare.detected = cfDetected;
  if (first.status < 200 || first.status >= 300) {
    if (isChallengeResponse(first.status, first.headers, first.body, first.contentType)) {
      result.cloudflare.challenge = true;
    }
    result.error = classifyHttpFailure({ stage: 'initialize', status: first.status, headers: first.headers, body: first.body, hadAuth });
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
  const parsedInit = parseRpcResponse(first);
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
  const negotiated = typeof initResponse.result.protocolVersion === 'string' ? initResponse.result.protocolVersion : protocolVersion;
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
  if (second.status < 200 || second.status >= 300) {
    result.error = classifyHttpFailure({ stage: 'initialized', status: second.status, headers: second.headers, body: second.body, hadAuth });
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
  while (pages < MAX_PAGES && tools.length < MAX_TOOLS) {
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
    if (pages === 0) {
      firstToolsStatus = pageResponse.status;
      firstToolsContentType = pageResponse.contentType;
    }
    if (pageResponse.status < 200 || pageResponse.status >= 300) {
      result.error = classifyHttpFailure({ stage: 'tools/list', status: pageResponse.status, headers: pageResponse.headers, body: pageResponse.body, hadAuth });
      result.durationMs = Date.now() - started;
      return result;
    }
    const parsedPage = parseRpcResponse(pageResponse);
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
      if (tools.length >= MAX_TOOLS) break;
      tools.push(tool);
    }
    if (typeof rpc.result.nextCursor === 'string' && rpc.result.nextCursor) {
      cursor = rpc.result.nextCursor;
    } else {
      break;
    }
  }
  if (toolsJsonRpcError) {
    const noToolsCapability = !result.initialize.capabilities.includes('tools');
    if (noToolsCapability && toolsJsonRpcError.code === -32601) {
      result.toolsList = { ok: true, skipped: true, httpStatus: firstToolsStatus, contentType: firstToolsContentType, pages, summary: null };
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
    httpStatus: firstToolsStatus,
    contentType: firstToolsContentType,
    pages,
    summary: summarizeTools(tools),
  };
  result.ok = true;
  result.durationMs = Date.now() - started;
  return result;
}
