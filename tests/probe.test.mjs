import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENTS } from '../src/clients.mjs';
import {
  ConfigProbeError,
  ProbeInputError,
  loadProbeTargetFromConfig,
  parseHeaderArg,
  probeMcp,
  resolveTemplate,
  validateProbeUrl,
} from '../src/probe.mjs';
import { startMockMcpServer } from './helpers/server.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('probe completes initialize -> notifications/initialized -> tools/list over JSON', async () => {
  const server = await startMockMcpServer();
  try {
    const result = await probeMcp({ url: server.url });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.initialize.httpStatus, 200);
    assert.equal(result.initialize.protocolVersion, '2025-11-25');
    assert.equal(result.initialize.serverInfo.name, 'local-test-mcp');
    assert.equal(result.initialize.sessionIdReturned, true);
    assert.deepEqual(result.initialize.capabilities, ['tools']);
    assert.equal(result.initialized.httpStatus, 202);
    assert.equal(result.toolsList.pages, 1);
    const summary = result.toolsList.summary;
    assert.equal(summary.total, 4);
    assert.equal(summary.annotated, 3);
    assert.equal(summary.missingAnnotations, 1);
    assert.equal(summary.title, 2);
    assert.deepEqual(summary.readOnlyHint, { true: 1, false: 1, missing: 1, invalid: 1 });
    assert.deepEqual(summary.destructiveHint, { true: 1, false: 1, missing: 2, invalid: 0 });
    assert.deepEqual(summary.idempotentHint, { true: 1, false: 1, missing: 2, invalid: 0 });
    assert.deepEqual(summary.openWorldHint, { true: 1, false: 1, missing: 2, invalid: 0 });
    assert.equal(summary.issues.length, 2);
    assert.equal(result.cloudflare.detected, false);
    assert.equal(result.cloudflare.challenge, false);

    assert.equal(server.requests.length, 3);
    assert.equal(server.requests[0].rpcMethod, 'initialize');
    assert.match(server.requests[0].headers.accept, /application\/json/);
    assert.match(server.requests[0].headers.accept, /text\/event-stream/);
    assert.equal(server.requests[1].rpcMethod, 'notifications/initialized');
    assert.equal(server.requests[1].headers['mcp-session-id'], 'sess-test-1');
    assert.equal(server.requests[1].headers['mcp-protocol-version'], '2025-11-25');
    assert.equal(server.requests[2].rpcMethod, 'tools/list');
  } finally {
    await server.close();
  }
});

test('probe accepts text/event-stream replies', async () => {
  const server = await startMockMcpServer();
  try {
    const result = await probeMcp({ url: `${server.base}/sse` });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.initialize.contentType, 'text/event-stream');
    assert.equal(result.toolsList.summary.total, 4);
    assert.equal(result.toolsList.summary.readOnlyHint.false, 1);
  } finally {
    await server.close();
  }
});

test('probe reports auth_required, auth_rejected and succeeds with the right header without leaking it', async () => {
  const secret = 'live-secret-token';
  const server = await startMockMcpServer({ authToken: secret });
  try {
    const missing = await probeMcp({ url: `${server.base}/auth` });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'auth_required');
    assert.equal(missing.error.stage, 'initialize');
    assert.equal(missing.error.httpStatus, 401);
    assert.equal(missing.error.wwwAuthenticate, 'Bearer realm="Test MCP"');
    assert.equal(missing.cloudflare.detected, false);

    const wrong = await probeMcp({ url: `${server.base}/auth`, headers: { Authorization: 'Bearer wrong-token' } });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.error.code, 'auth_rejected');
    assert.equal(JSON.stringify(wrong).includes('wrong-token'), false);

    const right = await probeMcp({ url: `${server.base}/auth`, headers: { Authorization: `Bearer ${secret}` } });
    assert.equal(right.ok, true, JSON.stringify(right.error));
    assert.equal(right.authHeaderSent, true);
    assert.deepEqual(right.headerNames, ['Authorization']);
    assert.equal(JSON.stringify(right).includes(secret), false);
  } finally {
    await server.close();
  }
  const xAuth = await probeMcp({
    url: 'https://mcp.example.com/mcp',
    headers: { 'X-Auth': 'custom-auth-token' },
    fetchImpl: async () => new Response('nope', { status: 401, headers: { 'content-type': 'text/plain' } }),
  });
  assert.equal(xAuth.error.code, 'auth_rejected');
  assert.equal(xAuth.authHeaderSent, true);
});

test('probe omits query strings from reported URLs so URL-carried secrets do not leak', async () => {
  const server = await startMockMcpServer();
  try {
    const result = await probeMcp({ url: `${server.url}?token=query-secret-12345` });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.urlHadQuery, true);
    assert.equal(result.url, server.url);
    assert.equal(JSON.stringify(result).includes('query-secret-12345'), false);
  } finally {
    await server.close();
  }
});

test('probe scrubs sent credentials echoed in server error bodies and fields', async () => {
  const server = await startMockMcpServer();
  const secret = 'echo-secret-12345';
  try {
    const result = await probeMcp({ url: `${server.base}/echo-auth`, headers: { Authorization: `Bearer ${secret}` } });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'auth_rejected');
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes('echo-secret'), false);
    assert.match(result.error.message, /<redacted>/);
    assert.equal(serialized.includes('wrong-header'), false);
  } finally {
    await server.close();
  }
});

test('probe scrubs echoed credentials in object keys, generic Bearer text and URL query error bodies', async () => {
  const server = await startMockMcpServer();
  try {
    const secret = 'key-secret-12345';
    const keyEcho = await probeMcp({ url: `${server.base}/echo-key`, headers: { Authorization: `Bearer ${secret}` } });
    assert.equal(keyEcho.ok, true, JSON.stringify(keyEcho.error));
    assert.equal(JSON.stringify(keyEcho).includes(secret), false);
    assert.ok(Object.prototype.hasOwnProperty.call(keyEcho.initialize.serverInfo, '<redacted>'));

    const querySecret = 'query-secret-12345';
    const queryEcho = await probeMcp({ url: `${server.base}/echo-url?token=${querySecret}` });
    assert.equal(queryEcho.ok, false);
    assert.equal(queryEcho.error.httpStatus, 400);
    assert.equal(queryEcho.urlHadQuery, true);
    const querySerialized = JSON.stringify(queryEcho);
    assert.equal(querySerialized.includes(querySecret), false);
    assert.match(queryEcho.error.message, /<redacted>/);

    const shortQuery = await probeMcp({ url: `${server.base}/echo-url?token=abc` });
    assert.equal(shortQuery.ok, false);
    assert.equal(JSON.stringify(shortQuery).includes('abc'), false);

    const genericBearer = await probeMcp({
      url: 'https://mcp.example.com/mcp',
      fetchImpl: async () => new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32000, message: 'upstream rejected Bearer unsent-secret-12345' },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    assert.equal(genericBearer.ok, false);
    assert.equal(genericBearer.error.code, 'jsonrpc_error');
    assert.equal(JSON.stringify(genericBearer).includes('unsent-secret-12345'), false);
    assert.match(genericBearer.error.message, /Bearer <redacted>/);
  } finally {
    await server.close();
  }
});

test('redaction never changes fixed probe status codes', async () => {
  const server = await startMockMcpServer({ authToken: 'expected-token' });
  try {
    const result = await probeMcp({ url: `${server.base}/auth`, headers: { Authorization: 'Bearer auth' } });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'auth_rejected');
    assert.equal(result.error.stage, 'initialize');
    assert.equal(result.error.hint, 'Check the token/header value and its expiry.');
  } finally {
    await server.close();
  }
});

test('probe does not follow redirects and never forwards headers across origins', async () => {
  const target = await startMockMcpServer();
  const source = await startMockMcpServer();
  try {
    const result = await probeMcp({
      url: `${source.base}/redirect?to=${encodeURIComponent(target.url)}`,
      headers: { Authorization: 'Bearer redirect-secret-12345', 'X-Api-Key': 'redirect-api-key-12345' },
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'redirect_not_followed');
    assert.equal(result.error.httpStatus, 302);
    assert.equal(source.requests.length, 1);
    assert.equal(target.requests.length, 0);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('redirect-secret-12345'), false);
    assert.equal(serialized.includes('redirect-api-key-12345'), false);
  } finally {
    await source.close();
    await target.close();
  }
});

test('probe scrubs all sent header/query values and URL path echoes', async () => {
  const server = await startMockMcpServer();
  try {
    const headerSecret = 'custom-header-secret-12345';
    const querySecret = 'general-query-secret-12345';
    const result = await probeMcp({
      url: `${server.base}/echo-custom?q=${querySecret}`,
      headers: { 'X-Custom-Secret': headerSecret },
    });
    assert.equal(result.ok, false);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(headerSecret), false);
    assert.equal(serialized.includes(querySecret), false);
    assert.match(result.error.message, /<redacted>/);

    const pathSecret = 'path-secret-12345';
    const pathResult = await probeMcp({
      url: `${server.base}/${pathSecret}/mcp`,
      headers: { Authorization: `Bearer ${pathSecret}` },
    });
    assert.equal(pathResult.ok, false);
    assert.equal(JSON.stringify(pathResult).includes(pathSecret), false);
  } finally {
    await server.close();
  }
});

test('probe detects Cloudflare 401 gate and Cloudflare challenge pages separately', async () => {
  const server = await startMockMcpServer();
  try {
    const gate = await probeMcp({ url: `${server.base}/cf401` });
    assert.equal(gate.ok, false);
    assert.equal(gate.error.code, 'auth_required');
    assert.equal(gate.error.wwwAuthenticate, 'Bearer realm="Test MCP"');
    assert.match(gate.error.message, /bearer token required/);
    assert.equal(gate.cloudflare.detected, true);
    assert.equal(gate.cloudflare.challenge, false);

    const challenge = await probeMcp({ url: `${server.base}/challenge` });
    assert.equal(challenge.ok, false);
    assert.equal(challenge.error.code, 'cloudflare_challenge');
    assert.equal(challenge.error.stage, 'initialize');
    assert.equal(challenge.cloudflare.detected, true);
    assert.equal(challenge.cloudflare.challenge, true);
    assert.match(challenge.error.hint, /Bot Fight Mode/);
  } finally {
    await server.close();
  }
});

test('probe classifies HTTP and protocol failures cleanly', async () => {
  const server = await startMockMcpServer();
  try {
    const cases = [
      ['/406', 'accept_header_rejected'],
      ['/missing', 'wrong_endpoint_or_transport'],
      ['/500', 'server_error'],
      ['/bad-json', 'invalid_mcp_response'],
      ['/bad-sse', 'invalid_mcp_response'],
    ];
    for (const [route, code] of cases) {
      const result = await probeMcp({ url: `${server.base}${route}` });
      assert.equal(result.ok, false, route);
      assert.equal(result.error.code, code, `${route}: ${JSON.stringify(result.error)}`);
    }
    const badJson = await probeMcp({ url: `${server.base}/bad-json` });
    assert.equal(badJson.error.stage, 'initialize');
    const missing = await probeMcp({ url: `${server.base}/missing` });
    assert.equal(missing.error.httpStatus, 404);
    assert.match(missing.error.hint, /Streamable HTTP/);
  } finally {
    await server.close();
  }
});

test('probe times out and classifies network errors without crashing', async () => {
  const server = await startMockMcpServer();
  try {
    const timedOut = await probeMcp({ url: `${server.base}/slow`, timeoutMs: 40 });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error.code, 'timeout');
    assert.match(timedOut.error.message, /timed out/);
    const stalledBody = await probeMcp({ url: `${server.base}/slow-body`, timeoutMs: 40 });
    assert.equal(stalledBody.ok, false);
    assert.equal(stalledBody.error.code, 'timeout');
  } finally {
    await server.close();
  }
  const network = await probeMcp({
    url: 'https://mcp.example.com/mcp',
    fetchImpl: async () => { throw new TypeError('simulated network down'); },
  });
  assert.equal(network.ok, false);
  assert.equal(network.error.code, 'network_error');
  assert.match(network.error.message, /simulated network down/);
});

test('probe follows tools/list pagination and skips tools/list when capability is absent', async () => {
  const server = await startMockMcpServer();
  try {
    const paged = await probeMcp({ url: `${server.base}/paginated` });
    assert.equal(paged.ok, true, JSON.stringify(paged.error));
    assert.equal(paged.toolsList.pages, 2);
    assert.equal(paged.toolsList.summary.total, 4);
    const toolRequests = server.requests.filter((req) => req.rpcMethod === 'tools/list');
    assert.equal(toolRequests.length, 2);
    assert.equal(toolRequests[1].body.params.cursor, 'page-2');

    const noTools = await probeMcp({ url: `${server.base}/no-tools` });
    assert.equal(noTools.ok, true, JSON.stringify(noTools.error));
    assert.equal(noTools.toolsList.skipped, true);
    assert.equal(noTools.toolsList.summary, null);

    const invalidAnnotations = await probeMcp({ url: `${server.base}/invalid-annotations` });
    assert.equal(invalidAnnotations.ok, true, JSON.stringify(invalidAnnotations.error));
    const badSummary = invalidAnnotations.toolsList.summary;
    assert.equal(badSummary.total, 2);
    assert.equal(badSummary.annotated, 0);
    assert.equal(badSummary.missingAnnotations, 1);
    assert.equal(badSummary.invalidAnnotations, 1);
    assert.deepEqual(badSummary.readOnlyHint, { true: 0, false: 0, missing: 1, invalid: 1 });
    assert.ok(badSummary.issues.some((issue) => issue.tool === 'bad_annotations' && /expected an object/.test(issue.message)));
    assert.ok(badSummary.issues.some((issue) => issue.tool === 'no_annotations' && /is missing/.test(issue.message)));
  } finally {
    await server.close();
  }
});

test('probe marks truncated pagination and enforces tool/page limits', async () => {
  const server = await startMockMcpServer();
  try {
    const endless = await probeMcp({ url: `${server.base}/endless-pages` });
    assert.equal(endless.ok, true, JSON.stringify(endless.error));
    assert.equal(endless.toolsList.pages, 20);
    assert.equal(endless.toolsList.truncated, true);
    assert.equal(endless.toolsList.summary.total, 0);

    const many = await probeMcp({ url: `${server.base}/many-tools` });
    assert.equal(many.ok, true, JSON.stringify(many.error));
    assert.equal(many.toolsList.summary.total, 1000);
    assert.equal(many.toolsList.truncated, true);

    const normal = await probeMcp({ url: server.url });
    assert.equal(normal.ok, true, JSON.stringify(normal.error));
    assert.equal(normal.toolsList.truncated, false);
  } finally {
    await server.close();
  }
});

test('probe rejects duplicate/reserved headers, control characters and missing input with explicit errors', async () => {
  await assert.rejects(() => probeMcp(), (error) => error instanceof ProbeInputError && /URL must be/.test(error.message));
  await assert.rejects(
    () => probeMcp({ url: 'https://mcp.example.com/mcp', headers: null }),
    (error) => error instanceof ProbeInputError && /headers must be/.test(error.message),
  );
  await assert.rejects(
    () => probeMcp({ url: 'https://mcp.example.com/mcp', headers: { 'X-Test': 'a\u0000b' } }),
    (error) => error instanceof ProbeInputError && /control characters/.test(error.message),
  );
  await assert.rejects(
    () => probeMcp({ url: 'https://mcp.example.com/mcp', timeoutMs: 0 }),
    (error) => error instanceof ProbeInputError && /timeoutMs/.test(error.message),
  );
  await assert.rejects(
    () => probeMcp({ url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer aaa', authorization: 'Bearer bbb' } }),
    (error) => error instanceof ProbeInputError && /duplicates another header/.test(error.message),
  );
  for (const name of ['Accept', 'content-type', 'MCP-Session-Id', 'mcp-protocol-version']) {
    await assert.rejects(
      () => probeMcp({ url: 'https://mcp.example.com/mcp', headers: { [name]: 'value' } }),
      (error) => error instanceof ProbeInputError && /managed by the probe/.test(error.message),
      name,
    );
  }
  assert.throws(
    () => parseHeaderArg('Authorization: Bearer abc '),
    (error) => error instanceof ProbeInputError && /leading or trailing whitespace/.test(error.message),
  );
});

test('header parsing, URL validation and template resolution fail explicitly on bad input', () => {
  assert.deepEqual(parseHeaderArg('Authorization: Bearer abc'), ['Authorization', 'Bearer abc']);
  assert.deepEqual(parseHeaderArg('X-Api-Key=abc=123'), ['X-Api-Key', 'abc=123']);
  assert.throws(() => parseHeaderArg('no-separator'), ProbeInputError);
  assert.throws(() => parseHeaderArg('Bad Name: x'), ProbeInputError);
  assert.throws(() => parseHeaderArg('X-Test: a\r\nb'), ProbeInputError);
  assert.throws(() => parseHeaderArg('Authorization\r\n: Bearer x'), ProbeInputError);
  assert.throws(() => parseHeaderArg('X-Test:\r\nInjected: 1'), ProbeInputError);
  assert.throws(() => parseHeaderArg('X-Test: value\u0000x'), ProbeInputError);
  try {
    parseHeaderArg('Authorization Bearer super-secret-token');
    assert.fail('expected malformed header to throw');
  } catch (error) {
    assert.ok(error instanceof ProbeInputError);
    assert.equal(error.message.includes('super-secret-token'), false);
  }

  assert.equal(validateProbeUrl('https://mcp.example.com/mcp').hostname, 'mcp.example.com');
  assert.equal(validateProbeUrl('http://127.0.0.1:1234/mcp').hostname, '127.0.0.1');
  assert.throws(() => validateProbeUrl('http://mcp.example.com/mcp'), ProbeInputError);
  assert.throws(() => validateProbeUrl(' https://mcp.example.com/mcp'), ProbeInputError);
  assert.throws(() => validateProbeUrl('https://user:pass@example.com/mcp'), ProbeInputError);
  assert.throws(() => validateProbeUrl('not-a-url'), ProbeInputError);
  assert.throws(() => validateProbeUrl('https://mcp.example.com/a\nb'), ProbeInputError);
  try {
    validateProbeUrl('ht!tp://super-secret-url-token');
    assert.fail('expected malformed URL to throw');
  } catch (error) {
    assert.ok(error instanceof ProbeInputError);
    assert.equal(error.message.includes('super-secret-url-token'), false);
  }

  const env = { TOKEN: 'abc', EMPTY: '' };
  assert.equal(resolveTemplate('Bearer ${env:TOKEN}', env), 'Bearer abc');
  assert.equal(resolveTemplate('Bearer {env:TOKEN}', env), 'Bearer abc');
  assert.equal(resolveTemplate('Bearer ${TOKEN}', env), 'Bearer abc');
  assert.equal(resolveTemplate('Bearer $TOKEN', env), 'Bearer abc');
  assert.equal(resolveTemplate('Bearer ${MISSING:-fallback}', env), 'Bearer fallback');
  assert.equal(resolveTemplate('Bearer ${TOKEN}', { TOKEN: 'abc$OTHER', OTHER: 'expanded' }), 'Bearer abc$OTHER');
  assert.equal(resolveTemplate('Bearer ${TOKEN}', { TOKEN: 'abc${OTHER}', OTHER: 'expanded' }), 'Bearer abc${OTHER}');
  assert.equal(resolveTemplate('Bearer ${MISSING:-$OTHER}', { OTHER: 'expanded' }), 'Bearer $OTHER');
  assert.throws(() => resolveTemplate('Bearer ${MISSING}', env), ProbeInputError);
  assert.throws(() => resolveTemplate('Bearer ${input:tok}', env), ProbeInputError);
  assert.throws(() => resolveTemplate('Bearer <YOUR_TOKEN>', env), ProbeInputError);
});

test('template resolution follows client syntax and never re-expands inserted values', () => {
  const env = { TOKEN: 'expanded', OTHER: 'do-not-expand' };
  const load = (client, content, fileName, envOverride = env) => (
    loadProbeTargetFromConfig({ client, content, fileName, env: envOverride })
  );
  const cursorWrong = load('cursor', JSON.stringify({
    mcpServers: { x: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } } },
  }), 'mcp.json');
  assert.equal(cursorWrong.headers.Authorization, 'Bearer ${TOKEN}');
  const cursorRight = load('cursor', JSON.stringify({
    mcpServers: { x: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${env:TOKEN}' } } },
  }), 'mcp.json');
  assert.equal(cursorRight.headers.Authorization, 'Bearer expanded');

  const codex = load('codex', `[mcp_servers.x]\nurl = "https://example.com/mcp"\nhttp_headers = { Authorization = "Bearer ${'${TOKEN}'}" }\n`, 'config.toml');
  assert.equal(codex.headers.Authorization, 'Bearer ${TOKEN}');

  const claudeWrong = load('claude-code', JSON.stringify({
    mcpServers: { x: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${env:TOKEN}' } } },
  }), 'claude.json');
  assert.equal(claudeWrong.headers.Authorization, 'Bearer ${env:TOKEN}');
  const claudeRight = load('claude-code', JSON.stringify({
    mcpServers: { x: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } } },
  }), 'claude.json');
  assert.equal(claudeRight.headers.Authorization, 'Bearer expanded');

  const opencodeWrong = load('opencode', JSON.stringify({
    mcp: { servers: { x: { type: 'remote', url: 'https://example.com/mcp', oauth: false, headers: { Authorization: 'Bearer $TOKEN' } } } },
  }), 'opencode.json');
  assert.equal(opencodeWrong.headers.Authorization, 'Bearer $TOKEN');
  const opencodeRight = load('opencode', JSON.stringify({
    mcp: { servers: { x: { type: 'remote', url: 'https://example.com/mcp', oauth: false, headers: { Authorization: 'Bearer {env:TOKEN}' } } } },
  }), 'opencode.json');
  assert.equal(opencodeRight.headers.Authorization, 'Bearer expanded');

  const geminiRight = load('gemini', JSON.stringify({
    mcpServers: { x: { httpUrl: 'https://example.com/mcp', headers: { Authorization: 'Bearer $TOKEN' } } },
  }), 'settings.json');
  assert.equal(geminiRight.headers.Authorization, 'Bearer expanded');

  const vscodeDefault = load('vscode', JSON.stringify({
    inputs: [
      { type: 'promptString', id: 'endpoint', default: 'https://example.com/mcp' },
      { type: 'promptString', id: 'token', default: 'Bearer token$OTHER', password: true },
    ],
    servers: { x: { type: 'http', url: '${input:endpoint}', headers: { Authorization: '${input:token}' } } },
  }), 'vscode.mcp.json');
  assert.equal(vscodeDefault.headers.Authorization, 'Bearer token$OTHER');
});

test('loadProbeTargetFromConfig resolves every shipped template and rejects placeholders/missing env', () => {
  const env = { MCP_TOKEN: 'token-value' };
  for (const client of CLIENTS) {
    const content = fs.readFileSync(path.join(REPO_ROOT, client.exampleFile), 'utf8');
    if (client.id === 'vscode' || client.id === 'cline') {
      assert.throws(
        () => loadProbeTargetFromConfig({ client: client.id, content, fileName: client.exampleFile, env }),
        (error) => error instanceof ProbeInputError && /input:|placeholder|interactive/i.test(error.message),
        client.id,
      );
      continue;
    }
    const target = loadProbeTargetFromConfig({ client: client.id, content, fileName: client.exampleFile, env });
    assert.equal(target.url, 'https://mcp.example.com/mcp', client.id);
    assert.equal(target.headers.Authorization, 'Bearer token-value', client.id);
    assert.equal(target.validation.valid, true, client.id);
  }
  const cursor = fs.readFileSync(path.join(REPO_ROOT, 'configs/cursor.mcp.json'), 'utf8');
  assert.throws(
    () => loadProbeTargetFromConfig({ client: 'cursor', content: cursor, env: {} }),
    (error) => error instanceof ProbeInputError && /MCP_TOKEN is not set/.test(error.message),
  );
});

test('loadProbeTargetFromConfig selects a named server and surfaces validation errors', () => {
  const content = JSON.stringify({
    mcpServers: {
      one: { url: 'https://one.example/mcp' },
      two: { url: 'https://two.example/mcp', headers: { Authorization: 'Bearer ${env:TOKEN}' } },
    },
  });
  const env = { TOKEN: 'abc' };
  assert.throws(
    () => loadProbeTargetFromConfig({ client: 'cursor', content, env }),
    (error) => error instanceof ProbeInputError && /multiple servers/.test(error.message),
  );
  const second = loadProbeTargetFromConfig({ client: 'cursor', content, env, serverName: 'two' });
  assert.equal(second.url, 'https://two.example/mcp');
  assert.equal(second.headers.Authorization, 'Bearer abc');
  assert.throws(
    () => loadProbeTargetFromConfig({ client: 'cursor', content, env, serverName: 'missing' }),
    (error) => error instanceof ProbeInputError && /not found/.test(error.message),
  );
  const invalid = JSON.stringify({ mcpServers: { one: { url: 'https://one.example/mcp' } } });
  assert.throws(
    () => loadProbeTargetFromConfig({ client: 'claude-code', content: invalid, env }),
    (error) => error instanceof ConfigProbeError && error.validation.errors.some((item) => item.code === 'missing_type'),
  );
  const disabled = JSON.stringify({
    mcp: { servers: { one: { type: 'remote', url: 'https://one.example/mcp', disabled: true } } },
  });
  assert.throws(
    () => loadProbeTargetFromConfig({ client: 'opencode', content: disabled, env }),
    (error) => error instanceof ProbeInputError && /disabled/.test(error.message),
  );
  const helper = JSON.stringify({
    mcpServers: { one: { type: 'http', url: 'https://one.example/mcp', headersHelper: 'cmd /c helper' } },
  });
  assert.throws(
    () => loadProbeTargetFromConfig({ client: 'claude-code', content: helper, env }),
    (error) => error instanceof ProbeInputError && /header helper/.test(error.message),
  );
  const protoConfig = '{"mcpServers":{"one":{"type":"http","url":"https://one.example/mcp","headers":{"__proto__":"value"}}}}';
  const protoTarget = loadProbeTargetFromConfig({ client: 'claude-code', content: protoConfig, env });
  assert.equal(Object.getPrototypeOf(protoTarget.headers), null);
  assert.equal(Object.prototype.hasOwnProperty.call(protoTarget.headers, '__proto__'), true);
  assert.equal(protoTarget.headers.__proto__, 'value');
  assert.equal(Object.prototype.value, undefined);
  const vscodeDefaults = JSON.stringify({
    inputs: [
      { type: 'promptString', id: 'endpoint', default: 'https://default.example/mcp' },
      { type: 'promptString', id: 'token', default: 'Bearer default-token' },
    ],
    servers: {
      one: {
        type: 'http',
        url: '${input:endpoint}',
        headers: { Authorization: '${input:token}' },
      },
    },
  });
  const vscodeTarget = loadProbeTargetFromConfig({ client: 'vscode', content: vscodeDefaults, env });
  assert.equal(vscodeTarget.url, 'https://default.example/mcp');
  assert.equal(vscodeTarget.headers.Authorization, 'Bearer default-token');
});

test('probe rejects unsafe protocol versions and non-ISO-8859-1 headers before sending follow-up requests', async () => {
  let calls = 0;
  const result = await probeMcp({
    url: 'https://mcp.example.com/mcp',
    headers: { Authorization: 'Bearer protocol-secret-123' },
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: '2025-11-25\u001b[31mFORGED\r\nBearer protocol-secret-123',
          capabilities: { tools: {} },
          serverInfo: { name: 'bad' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess' } });
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invalid_mcp_response');
  assert.equal(result.error.stage, 'initialize');
  assert.match(result.error.message, /protocolVersion/);
  assert.equal(JSON.stringify(result).includes('protocol-secret-123'), false);
  assert.equal(JSON.stringify(result).includes('\u001b'), false);
  await assert.rejects(
    () => probeMcp({ url: 'https://mcp.example.com/mcp', protocolVersion: 'bad\r\nvalue', fetchImpl: async () => new Response('{}') }),
    (error) => error instanceof ProbeInputError && /protocolVersion/.test(error.message),
  );
});

test('probe counts malformed tool entries and sanitizes server-provided names and messages', async () => {
  const result = await probeMcp({
    url: 'https://mcp.example.com/mcp',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'x' } },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess' } });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            null,
            { description: 'missing name' },
            { name: 'evil\u001b[31m\r\nFORGED', annotations: 'bad' },
            { name: 'ok', annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
          ],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const summary = result.toolsList.summary;
  assert.equal(summary.total, 4);
  assert.equal(summary.annotated, 1);
  assert.equal(summary.missingAnnotations, 2);
  assert.equal(summary.invalidAnnotations, 1);
  for (const field of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
    const counts = summary[field];
    assert.equal(counts.true + counts.false + counts.missing + counts.invalid, summary.total, field);
  }
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('\u001b'), false);
  assert.match(serialized, /evil\\\\u001b\[31m\\\\r\\\\nFORGED/);
  assert.ok(summary.issues.some((issue) => issue.message === 'Tool entry has no string name.'));
});

test('probe marks Cloudflare challenge state on follow-up requests', async () => {
  const server = await startMockMcpServer();
  try {
    const result = await probeMcp({ url: `${server.base}/cf-followup` });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'cloudflare_challenge');
    assert.equal(result.error.stage, 'initialized');
    assert.equal(result.cloudflare.detected, true);
    assert.equal(result.cloudflare.challenge, true);
  } finally {
    await server.close();
  }
});

test('probe enforces header byte/whitespace rules, timeout bounds and response size limit', async () => {
  await assert.rejects(
    () => probeMcp({ url: 'https://mcp.example.com/mcp', headers: { 'X-Test': 'тест' }, fetchImpl: async () => new Response('{}') }),
    (error) => error instanceof ProbeInputError && /ISO-8859-1/.test(error.message),
  );
  await assert.rejects(
    () => probeMcp({ url: 'https://mcp.example.com/mcp', headers: { 'X-Test': ' value ' }, fetchImpl: async () => new Response('{}') }),
    (error) => error instanceof ProbeInputError && /leading or trailing whitespace/.test(error.message),
  );
  await assert.rejects(
    () => probeMcp({ url: 'https://mcp.example.com/mcp', timeoutMs: 2_147_483_648, fetchImpl: async () => new Response('{}') }),
    (error) => error instanceof ProbeInputError && /2147483647/.test(error.message),
  );
  assert.throws(
    () => parseHeaderArg('X-Test: тест'),
    (error) => error instanceof ProbeInputError && /ISO-8859-1/.test(error.message),
  );
  assert.throws(
    () => parseHeaderArg('X-Test: bad\u009bvalue'),
    (error) => error instanceof ProbeInputError && /control characters/.test(error.message),
  );
  const tooBig = '{"jsonrpc":"2.0","id":1,"result":{"blob":"' + 'a'.repeat(8 * 1024 * 1024) + '"}}';
  const limited = await probeMcp({
    url: 'https://mcp.example.com/mcp',
    fetchImpl: async () => new Response(tooBig, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  assert.equal(limited.ok, false);
  assert.equal(limited.error.code, 'response_too_large');
  assert.equal(limited.error.stage, 'initialize');
  assert.equal(limited.error.httpStatus, 200);
  const bom = await probeMcp({
    url: 'https://mcp.example.com/mcp',
    fetchImpl: async (url, init) => {
      const request = JSON.parse(init.body);
      if (request.method === 'initialize') {
        return new Response('\ufeff' + JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'bom' } },
        }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess' } });
      }
      if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return new Response('\ufeff' + JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(bom.ok, true, JSON.stringify(bom.error));
  assert.equal(bom.initialize.serverInfo.name, 'bom');
});

test('probe safely handles deeply nested serverInfo objects without overflowing the stack', async () => {
  const depth = 5000;
  const nested = '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
  const result = await probeMcp({
    url: 'https://mcp.example.com/mcp',
    fetchImpl: async (url, init) => {
      const request = JSON.parse(init.body);
      if (request.method === 'initialize') {
        return new Response(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":${nested}}}`, {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess' },
        });
      }
      if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.ok(JSON.stringify(result.initialize.serverInfo).includes('<truncated>'));
});
