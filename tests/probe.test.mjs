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
  } finally {
    await server.close();
  }
});

test('header parsing, URL validation and template resolution fail explicitly on bad input', () => {
  assert.deepEqual(parseHeaderArg('Authorization: Bearer abc'), ['Authorization', 'Bearer abc']);
  assert.deepEqual(parseHeaderArg('X-Api-Key=abc=123'), ['X-Api-Key', 'abc=123']);
  assert.throws(() => parseHeaderArg('no-separator'), ProbeInputError);
  assert.throws(() => parseHeaderArg('Bad Name: x'), ProbeInputError);
  assert.throws(() => parseHeaderArg('X-Test: a\r\nb'), ProbeInputError);

  assert.equal(validateProbeUrl('https://mcp.example.com/mcp').hostname, 'mcp.example.com');
  assert.equal(validateProbeUrl('http://127.0.0.1:1234/mcp').hostname, '127.0.0.1');
  assert.throws(() => validateProbeUrl('http://mcp.example.com/mcp'), ProbeInputError);
  assert.throws(() => validateProbeUrl(' https://mcp.example.com/mcp'), ProbeInputError);
  assert.throws(() => validateProbeUrl('https://user:pass@example.com/mcp'), ProbeInputError);
  assert.throws(() => validateProbeUrl('not-a-url'), ProbeInputError);

  const env = { TOKEN: 'abc', EMPTY: '' };
  assert.equal(resolveTemplate('Bearer ${env:TOKEN}', env), 'Bearer abc');
  assert.equal(resolveTemplate('Bearer {env:TOKEN}', env), 'Bearer abc');
  assert.equal(resolveTemplate('Bearer ${TOKEN}', env), 'Bearer abc');
  assert.equal(resolveTemplate('Bearer $TOKEN', env), 'Bearer abc');
  assert.equal(resolveTemplate('Bearer ${MISSING:-fallback}', env), 'Bearer fallback');
  assert.throws(() => resolveTemplate('Bearer ${MISSING}', env), ProbeInputError);
  assert.throws(() => resolveTemplate('Bearer ${input:tok}', env), ProbeInputError);
  assert.throws(() => resolveTemplate('Bearer <YOUR_TOKEN>', env), ProbeInputError);
});

test('loadProbeTargetFromConfig resolves every shipped template and rejects placeholders/missing env', () => {
  const env = { SEECH_MCP_TOKEN: 'token-value' };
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
    assert.equal(target.url, 'https://useseech.com/mcp', client.id);
    assert.equal(target.headers.Authorization, 'Bearer token-value', client.id);
    assert.equal(target.validation.valid, true, client.id);
  }
  const cursor = fs.readFileSync(path.join(REPO_ROOT, 'configs/cursor.mcp.json'), 'utf8');
  assert.throws(
    () => loadProbeTargetFromConfig({ client: 'cursor', content: cursor, env: {} }),
    (error) => error instanceof ProbeInputError && /SEECH_MCP_TOKEN is not set/.test(error.message),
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
});
