import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENTS, EXAMPLE_NAME, EXAMPLE_URL } from '../src/clients.mjs';
import { generateConfig } from '../src/generate.mjs';
import { detectClient, validateConfig } from '../src/validate.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = (value) => JSON.stringify(value);

function validate(client, content, fileName = 'test.json') {
  return validateConfig({ client, content, fileName });
}

function hasCode(items, code) {
  return items.some((item) => item.code === code);
}

function assertError(client, content, code, fileName) {
  const result = validate(client, content, fileName);
  assert.equal(result.valid, false, `expected invalid ${client} config for ${code}`);
  assert.ok(hasCode(result.errors, code), `expected ${code} in ${json(result.errors)}`);
  return result;
}

test('every shipped template validates with one Streamable HTTP server and no warnings', () => {
  const expectations = {
    cursor: { variant: 'mcp-json', headers: ['Authorization'] },
    'claude-code': { variant: 'mcp-json', headers: ['Authorization'] },
    codex: { variant: 'codex', bearerTokenEnvVar: 'MCP_TOKEN', headers: [] },
    vscode: { variant: 'editor', headers: ['Authorization'] },
    windsurf: { variant: 'mcp-config', headers: ['Authorization'] },
    cline: { variant: 'flat', headers: ['Authorization'] },
    opencode: { variant: 'opencode-v2', headers: ['Authorization'] },
    gemini: { variant: 'httpUrl', headers: ['Authorization'] },
  };
  for (const client of CLIENTS) {
    const content = fs.readFileSync(path.join(REPO_ROOT, client.exampleFile), 'utf8');
    const result = validateConfig({ client: client.id, content, fileName: client.exampleFile });
    assert.equal(result.valid, true, `${client.id} should validate: ${json(result.errors)}`);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, [], `${client.id} should have no warnings`);
    assert.equal(result.servers.length, 1);
    const server = result.servers[0];
    assert.equal(server.name, EXAMPLE_NAME);
    assert.equal(server.url, EXAMPLE_URL);
    assert.equal(server.transport, 'streamable-http');
    assert.equal(server.variant, expectations[client.id].variant);
    assert.deepEqual(server.headers, expectations[client.id].headers);
    if (expectations[client.id].bearerTokenEnvVar) {
      assert.equal(server.bearerTokenEnvVar, expectations[client.id].bearerTokenEnvVar);
    }
  }
});

test('generate -> validate roundtrip works for every client', () => {
  for (const client of CLIENTS) {
    const content = generateConfig({
      client: client.id,
      name: 'my-server',
      url: 'https://mcp.example.com/mcp',
      tokenEnv: 'MY_TOKEN',
    });
    const result = validateConfig({ client: client.id, content, fileName: `${client.id}.generated` });
    assert.equal(result.valid, true, `${client.id}: ${json(result.errors)}`);
    assert.equal(result.servers[0].name, 'my-server');
    assert.equal(result.servers[0].url, 'https://mcp.example.com/mcp');
  }
});

test('duplicate JSON keys are rejected for server maps and headers', () => {
  assertError('cursor', '{"mcpServers":{"seech":{"url":"https://a.example/mcp"},"seech":{"url":"https://b.example/mcp"}}}', 'duplicate_key');
  assertError('claude-code', '{"mcpServers":{"seech":{"type":"http","url":"https://a.example/mcp","headers":{"Authorization":"Bearer a","Authorization":"Bearer b"}}}}', 'duplicate_key');
});

test('empty, null, malformed and wrong-root inputs fail explicitly', () => {
  for (const client of CLIENTS) {
    assertError(client.id, '', 'empty_input', 'empty.json');
    assertError(client.id, '   \n', 'empty_input', 'empty.json');
  }
  assertError('cursor', 'null', 'invalid_root');
  assertError('cursor', '[]', 'invalid_root');
  assertError('cursor', '{"mcpServers":', 'parse_error');
  assertError('codex', '[mcp_servers.seech\nurl = "x"', 'parse_error', 'config.toml');
  assertError('cursor', '{}', 'missing_mcp_servers');
  assertError('cursor', '{"mcpServers":{}}', 'no_servers');
  assertError('codex', '# comment only\n', 'missing_mcp_servers', 'config.toml');
  assertError('opencode', '{"mcp":{"servers":{}}}', 'no_servers');
});

test('Cursor validates mcpServers and settings.json mcp.servers and catches serverUrl', () => {
  const wrong = assertError('cursor', json({ mcpServers: { x: { serverUrl: 'https://a.example/mcp' } } }), 'wrong_url_key');
  assert.equal(wrong.servers.length, 0);
  assertError('cursor', json({ mcpServers: { x: { httpUrl: 'https://a.example/mcp' } } }), 'wrong_url_key');
  assertError('cursor', json({ mcpServers: { x: { url: 'https://a.example/mcp', type: 'sse' } } }), 'invalid_type');
  const settings = validate('cursor', json({ mcp: { servers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${env:TOKEN}' } } } } }), 'settings.json');
  assert.equal(settings.valid, true);
  assert.equal(settings.servers[0].variant, 'settings-mcp-servers');
  assert.ok(settings.notes.some((note) => note.includes('3.35.4')));
});

test('Claude Code requires type http or streamable-http and rejects stdio/SSE', () => {
  assertError('claude-code', json({ mcpServers: { x: { url: 'https://a.example/mcp' } } }), 'missing_type');
  assertError('claude-code', json({ mcpServers: { x: { type: 'sse', url: 'https://a.example/mcp' } } }), 'unsupported_transport');
  assertError('claude-code', json({ mcpServers: { x: { command: 'npx', args: [] } } }), 'stdio_target');
  assertError('claude-code', json({ mcpServers: { x: { type: 'http', serverUrl: 'https://a.example/mcp' } } }), 'wrong_url_key');
  const alias = validate('claude-code', json({ mcpServers: { x: { type: 'streamable-http', url: 'https://a.example/mcp' } } }));
  assert.equal(alias.valid, true);
  const withHeaders = validate('claude-code', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${MY_TOKEN}' }, headersHelper: 'cmd' } } }));
  assert.equal(withHeaders.valid, true);
});

test('Codex validates TOML auth fields and catches token-in-env naming mistakes', () => {
  assertError('codex', '[mcp_servers.x]\nserverUrl = "https://a.example/mcp"\n', 'wrong_url_key', 'config.toml');
  assertError('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nbearer_token_env_var = "Bearer abc123"\n', 'invalid_env_var_name', 'config.toml');
  assertError('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nenv_http_headers = { Authorization = "bearer token" }\n', 'invalid_env_var_name', 'config.toml');
  const warnings = validate('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nbearer_token_env_var = "TOKEN"\nhttp_headers = { Authorization = "Bearer ${TOKEN}" }\n', 'config.toml');
  assert.equal(warnings.valid, true);
  assert.ok(hasCode(warnings.warnings, 'env_syntax'));
  assert.ok(hasCode(warnings.warnings, 'redundant_auth'));
  const envHeaders = validate('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nenv_http_headers = { "X-Api-Key" = "API_KEY" }\nenabled = false\n', 'config.toml');
  assert.equal(envHeaders.valid, true);
  assert.deepEqual(envHeaders.servers[0].envHttpHeaders, { 'X-Api-Key': 'API_KEY' });
  assert.equal(envHeaders.servers[0].disabled, true);
  const protoEnvHeaders = validate('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nenv_http_headers = { "__proto__" = "PROTO_TOKEN" }\n', 'config.toml');
  assert.equal(protoEnvHeaders.valid, true);
  assert.equal(Object.getPrototypeOf(protoEnvHeaders.servers[0].envHttpHeaders), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(protoEnvHeaders.servers[0].envHttpHeaders, '__proto__'), true);
  assert.equal(protoEnvHeaders.servers[0].envHttpHeaders.__proto__, 'PROTO_TOKEN');
  assert.equal(Object.prototype.PROTO_TOKEN, undefined);
});

test('VS Code supports editor and portable schemas and checks input references', () => {
  const editor = validate('vscode', json({
    inputs: [{ type: 'promptString', id: 'tok', description: 'Token', password: true }],
    servers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${input:tok}' } } },
  }));
  assert.equal(editor.valid, true);
  assert.equal(editor.servers[0].variant, 'editor');
  assertError('vscode', json({ servers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${input:missing}' } } } }), 'unknown_input_reference');
  const portable = validate('vscode', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } } } }));
  assert.equal(portable.valid, true);
  assert.equal(portable.servers[0].variant, 'portable');
  assertError('vscode', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${input:tok}' } } } }), 'unsupported_portable_input');
  assertError('vscode', json({ servers: {}, mcpServers: {} }), 'ambiguous_format');
  assertError('vscode', json({ servers: { x: { type: 'http', serverUrl: 'https://a.example/mcp' } } }), 'wrong_url_key');
  assertError('vscode', json({ servers: { x: { type: 'sse', url: 'https://a.example/mcp' } } }), 'unsupported_transport');
  const envFileWarning = validate('vscode', json({ servers: { x: { type: 'http', url: 'https://a.example/mcp', envFile: '.env' } } }));
  assert.equal(envFileWarning.valid, true);
  assert.ok(hasCode(envFileWarning.warnings, 'editor_only_field'));
});

test('Windsurf accepts serverUrl and url but rejects httpUrl and conflicting values', () => {
  const serverUrl = validate('windsurf', json({ mcpServers: { x: { serverUrl: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${env:TOKEN}' } } } }));
  assert.equal(serverUrl.valid, true);
  assert.equal(serverUrl.servers[0].url, 'https://a.example/mcp');
  const url = validate('windsurf', json({ mcpServers: { x: { url: 'https://a.example/mcp' } } }));
  assert.equal(url.valid, true);
  assertError('windsurf', json({ mcpServers: { x: { httpUrl: 'https://a.example/mcp' } } }), 'wrong_url_key');
  assertError('windsurf', json({ mcpServers: { x: { serverUrl: 'https://a.example/mcp', url: 'https://b.example/mcp' } } }), 'conflicting_url_keys');
});

test('Cline accepts flat docs and nested CLI shapes and catches omitted type', () => {
  assertError('cline', json({ mcpServers: { x: { url: 'https://a.example/mcp' } } }), 'missing_type');
  assertError('cline', json({ mcpServers: { x: { type: 'streamable-http', url: 'https://a.example/mcp' } } }), 'invalid_type');
  assertError('cline', json({ mcpServers: { x: { type: 'sse', url: 'https://a.example/mcp' } } }), 'unsupported_transport');
  assertError('cline', json({ mcpServers: { x: { type: 'streamableHttp', url: 'https://a.example/mcp', serverUrl: 'https://b.example/mcp' } } }), 'wrong_url_key');
  const nested = validate('cline', json({ mcpServers: { x: { transport: { type: 'streamableHttp', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer x' } } } } }));
  assert.equal(nested.valid, true);
  assert.equal(nested.servers[0].variant, 'nested-transport');
  assert.equal(nested.servers[0].url, 'https://a.example/mcp');
  assert.ok(nested.notes.some((note) => note.includes('3.0.77')));
  assertError('cline', json({ mcpServers: { x: { type: 'streamableHttp', url: 'https://a.example/mcp', transport: { type: 'streamableHttp', url: 'https://a.example/mcp' } } } }), 'mixed_cline_shapes');
});

test('OpenCode V2 catches V1 shapes, enabled, and missing oauth:false warning', () => {
  assertError('opencode', json({ mcpServers: { x: { type: 'remote', url: 'https://a.example/mcp' } } }), 'wrong_top_level_key');
  assertError('opencode', json({ mcp: { x: { type: 'remote', url: 'https://a.example/mcp' } } }), 'legacy_v1_shape');
  assertError('opencode', json({ mcp: { servers: { x: { type: 'remote', url: 'https://a.example/mcp', enabled: false } } } }), 'legacy_enabled_key');
  assertError('opencode', json({ mcp: { servers: { x: { type: 'http', url: 'https://a.example/mcp' } } } }), 'invalid_type');
  assertError('opencode', json({ mcp: { servers: { x: { type: 'local', command: ['npx'] } } } }), 'stdio_target');
  const oauthWarn = validate('opencode', json({ mcp: { servers: { x: { type: 'remote', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer {env:TOKEN}' } } } } }));
  assert.equal(oauthWarn.valid, true);
  assert.ok(hasCode(oauthWarn.warnings, 'oauth_not_disabled'));
  const fixed = validate('opencode', json({ mcp: { servers: { x: { type: 'remote', url: 'https://a.example/mcp', oauth: false, headers: { Authorization: 'Bearer {env:TOKEN}' } } } } }));
  assert.equal(fixed.valid, true);
  assert.equal(hasCode(fixed.warnings, 'oauth_not_disabled'), false);
});

test('Gemini CLI accepts httpUrl and url+type:http, rejects bare url as SSE', () => {
  assertError('gemini', json({ mcpServers: { x: { url: 'https://a.example/mcp' } } }), 'gemini_url_is_sse');
  assertError('gemini', json({ mcpServers: { x: { url: 'https://a.example/mcp', type: 'sse' } } }), 'gemini_url_is_sse');
  assertError('gemini', json({ mcpServers: { x: { httpUrl: 'https://a.example/mcp', url: 'https://b.example/mcp' } } }), 'conflicting_url_keys');
  assertError('gemini', json({ mcpServers: { x: { serverUrl: 'https://a.example/mcp' } } }), 'wrong_url_key');
  const cliShape = validate('gemini', json({ mcpServers: { x: { url: 'https://a.example/mcp', type: 'http', headers: { Authorization: 'Bearer ${TOKEN}' } } } }));
  assert.equal(cliShape.valid, true);
  assert.equal(cliShape.servers[0].variant, 'url-type-http');
  assert.ok(cliShape.notes.some((note) => note.includes('0.74.1')));
  const warnings = validate('gemini', json({ mcpServers: { my_server: { httpUrl: 'https://a.example/mcp', trust: true, timeout: 5000 } } }));
  assert.equal(warnings.valid, true);
  assert.ok(hasCode(warnings.warnings, 'underscore_server_name'));
  assert.ok(hasCode(warnings.warnings, 'trust_bypasses_confirmations'));
  assertError('gemini', json({ mcpServers: { x: { httpUrl: 'https://a.example/mcp', timeout: -1 } } }), 'invalid_field');
});

test('documented URL template placeholders are accepted while unknown templates are rejected', () => {
  const cursor = validate('cursor', json({ mcpServers: { x: { url: 'https://${env:MCP_HOST}/mcp' } } }));
  assert.equal(cursor.valid, true, JSON.stringify(cursor.errors));
  assert.equal(cursor.servers[0].url, null);
  assert.equal(cursor.servers[0].urlHasPlaceholder, true);

  const claude = validate('claude-code', json({ mcpServers: { x: { type: 'http', url: '${MCP_URL}' } } }));
  assert.equal(claude.valid, true, JSON.stringify(claude.errors));

  const editor = validate('vscode', json({
    inputs: [{ type: 'promptString', id: 'endpoint' }],
    servers: { x: { type: 'http', url: '${input:endpoint}' } },
  }));
  assert.equal(editor.valid, true, JSON.stringify(editor.errors));

  const portable = validate('vscode', json({ mcpServers: { x: { type: 'http', url: 'https://${MCP_HOST}/mcp' } } }));
  assert.equal(portable.valid, true, JSON.stringify(portable.errors));

  const opencode = validate('opencode', json({ mcp: { servers: { x: { type: 'remote', url: '{env:MCP_URL}' } } } }));
  assert.equal(opencode.valid, true, JSON.stringify(opencode.errors));

  const gemini = validate('gemini', json({ mcpServers: { x: { httpUrl: 'https://$MCP_HOST/mcp' } } }));
  assert.equal(gemini.valid, true, JSON.stringify(gemini.errors));
  const geminiFull = validate('gemini', json({ mcpServers: { x: { httpUrl: '${MCP_URL}' } } }));
  assert.equal(geminiFull.valid, true, JSON.stringify(geminiFull.errors));

  const windsurf = validate('windsurf', json({ mcpServers: { x: { serverUrl: 'https://${env:MCP_HOST}/mcp' } } }));
  assert.equal(windsurf.valid, true, JSON.stringify(windsurf.errors));

  assertError('codex', '[mcp_servers.x]\nurl = "https://${MCP_HOST}/mcp"\n', 'invalid_url', 'config.toml');
});

test('URL templates still enforce HTTPS, reject credentials and check query/input references', () => {
  const cursor = (url) => validate('cursor', json({ mcpServers: { x: { url } } }));
  assertError('cursor', json({ mcpServers: { x: { url: 'http://${env:HOST}/mcp' } } }), 'insecure_http');
  assertError('cursor', json({ mcpServers: { x: { url: 'ftp://${env:HOST}/mcp' } } }), 'unsupported_scheme');
  assertError('cursor', json({ mcpServers: { x: { url: 'https://user:pass@${env:HOST}/mcp' } } }), 'embedded_credentials');
  const localTemplate = cursor('http://localhost:${env:PORT}/mcp');
  assert.equal(localTemplate.valid, true, JSON.stringify(localTemplate.errors));
  assert.ok(hasCode(localTemplate.warnings, 'localhost_http'));
  const withPort = cursor('https://${env:HOST}:${env:PORT}/mcp');
  assert.equal(withPort.valid, true, JSON.stringify(withPort.errors));
  assert.equal(withPort.servers[0].urlHasPlaceholder, true);
  const queryTemplate = cursor('https://${env:HOST}/mcp?token=abc');
  assert.equal(queryTemplate.valid, true, JSON.stringify(queryTemplate.errors));
  assert.ok(hasCode(queryTemplate.warnings, 'secret_in_url'));
  assertError('cursor', json({ mcpServers: { x: { url: 'https://${HOST}/mcp' } } }), 'invalid_url');

  assertError('vscode', json({
    servers: { x: { type: 'http', url: '${input:missing}' } },
  }), 'unknown_input_reference');
  assertError('vscode', json({
    servers: { x: { type: 'http', url: '${MCP_URL}' } },
  }), 'invalid_url');
  const editor = validate('vscode', json({
    inputs: [{ type: 'promptString', id: 'endpoint' }],
    servers: { x: { type: 'http', url: '${input:endpoint}' } },
  }));
  assert.equal(editor.valid, true, JSON.stringify(editor.errors));
});

test('header validation rejects whitespace/injection/case duplicates and warns on literal auth', () => {
  const claude = (headers) => json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers } } });
  assertError('claude-code', claude({ Authorization: 'Bearer x\r\nX-Evil: 1' }), 'header_injection');
  assertError('claude-code', claude({ Authorization: 'Bearer x ' }), 'header_whitespace');
  assertError('claude-code', claude({ Authorization: 'Bearer x', authorization: 'Bearer y' }), 'duplicate_header_name');
  assertError('claude-code', claude({ 'Bad Header': 'x' }), 'invalid_header_name');
  assertError('claude-code', claude({ Authorization: 42 }), 'invalid_header_value');
  assertError('claude-code', claude({ 'X-Test': 'a\u0000b' }), 'invalid_header_value');
  const literal = validate('claude-code', claude({ Authorization: 'Bearer abc123' }));
  assert.equal(literal.valid, true);
  assert.ok(hasCode(literal.warnings, 'literal_auth_header'));
  const literalSensitive = validate('claude-code', claude({ Authorization: 'Basic dXNlcjpwYXNz', 'X-Api-Key': 'literal-secret' }));
  assert.equal(literalSensitive.warnings.filter((item) => item.code === 'literal_auth_header').length, 2);
  const envSensitive = validate('claude-code', claude({ 'X-Api-Key': '${env:API_KEY}' }));
  assert.equal(hasCode(envSensitive.warnings, 'literal_auth_header'), false);
  const placeholder = validate('claude-code', claude({ Authorization: 'Bearer ${TOKEN}' }));
  assert.equal(hasCode(placeholder.warnings, 'literal_auth_header'), false);
});

test('URL validation rejects insecure HTTP, credentials and whitespace and warns on secrets', () => {
  const cursor = (url) => json({ mcpServers: { x: { url } } });
  assertError('cursor', cursor('http://mcp.example.com/mcp'), 'insecure_http');
  const local = validate('cursor', cursor('http://127.0.0.1:3000/mcp'));
  assert.equal(local.valid, true);
  assert.ok(hasCode(local.warnings, 'localhost_http'));
  assertError('cursor', cursor('https://user:pass@example.com/mcp'), 'embedded_credentials');
  assertError('cursor', cursor(' https://example.com/mcp '), 'url_whitespace');
  assertError('cursor', cursor('not a url'), 'invalid_url');
  assertError('cursor', cursor('ftp://example.com/mcp'), 'unsupported_scheme');
  assertError('cursor', cursor('https://example.com/a\nb'), 'invalid_url');
  const secret = validate('cursor', json({ mcpServers: { x: { url: 'https://example.com/mcp?token=abc' } } }));
  assert.equal(secret.valid, true);
  assert.ok(hasCode(secret.warnings, 'secret_in_url'));
  assert.equal(secret.servers[0].url, 'https://example.com/mcp');
  assert.equal(JSON.stringify(secret).includes('token=abc'), false);
  const signed = validate('cursor', json({ mcpServers: { x: { url: 'https://example.com/mcp?signature=abc' } } }));
  assert.ok(hasCode(signed.warnings, 'secret_in_url'));
  const malformed = validate('cursor', cursor('ht!tp://super-secret-value'));
  assert.equal(malformed.valid, false);
  assert.equal(JSON.stringify(malformed).includes('super-secret-value'), false);
  assert.match(malformed.errors[0].message, /value omitted/);
});

test('header env syntax warnings match each client', () => {
  const claude = validate('claude-code', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${env:TOKEN}' } } } }));
  assert.ok(hasCode(claude.warnings, 'env_syntax'));
  const opencode = validate('opencode', json({ mcp: { servers: { x: { type: 'remote', url: 'https://a.example/mcp', oauth: false, headers: { Authorization: 'Bearer $TOKEN' } } } } }));
  assert.ok(hasCode(opencode.warnings, 'env_syntax'));
  const opencodeCurrency = validate('opencode', json({ mcp: { servers: { x: { type: 'remote', url: 'https://a.example/mcp', oauth: false, headers: { Authorization: 'Bearer $100' } } } } }));
  assert.equal(hasCode(opencodeCurrency.warnings, 'env_syntax'), false);
  const gemini = validate('gemini', json({ mcpServers: { x: { httpUrl: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${env:TOKEN}' } } } }));
  assert.ok(hasCode(gemini.warnings, 'env_syntax'));
  const editor = validate('vscode', json({ servers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } } } }));
  assert.ok(hasCode(editor.warnings, 'env_syntax'));
  const portable = validate('vscode', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${env:TOKEN}' } } } }));
  assert.ok(hasCode(portable.warnings, 'env_syntax'));
  const windsurf = validate('windsurf', json({ mcpServers: { x: { serverUrl: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } } } }));
  assert.ok(hasCode(windsurf.warnings, 'env_syntax'));
  const cline = validate('cline', json({ mcpServers: { x: { type: 'streamableHttp', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer ${env:TOKEN}' } } } }));
  assert.ok(hasCode(cline.warnings, 'env_syntax'));
  const xAuth = validate('claude-code', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { 'X-Auth': 'literal-secret' } } } }));
  assert.ok(hasCode(xAuth.warnings, 'literal_auth_header'));
});

test('invalid field values are not echoed back in validation output', () => {
  const secret = 'super-secret-invalid-type-98765';
  for (const [client, content] of [
    ['claude-code', { mcpServers: { x: { type: secret, url: 'https://a.example/mcp' } } }],
    ['vscode', { servers: { x: { type: secret, url: 'https://a.example/mcp' } } }],
    ['cline', { mcpServers: { x: { type: secret, url: 'https://a.example/mcp' } } }],
    ['opencode', { mcp: { servers: { x: { type: secret, url: 'https://a.example/mcp' } } } }],
    ['gemini', { mcpServers: { x: { httpUrl: 'https://a.example/mcp', type: secret } } }],
  ]) {
    const result = validate(client, json(content));
    assert.equal(result.valid, false, client);
    assert.equal(JSON.stringify(result).includes(secret), false, client);
  }
});

test('unknown keys are reported as warnings instead of being silently accepted', () => {
  const result = validate('cursor', json({ mcpServers: { x: { url: 'https://a.example/mcp', fancyNewField: true } } }));
  assert.equal(result.valid, true);
  assert.ok(hasCode(result.warnings, 'unknown_key'));
});

test('detectClient uses file names and content and returns null when ambiguous', () => {
  assert.equal(detectClient({ fileName: 'configs/cursor.mcp.json', content: '{}' }), 'cursor');
  assert.equal(detectClient({ fileName: 'C:\\Users\\me\\.codex\\config.toml', content: '' }), 'codex');
  assert.equal(detectClient({ fileName: 'configs/gemini.settings.json', content: '{}' }), 'gemini');
  assert.equal(detectClient({ fileName: 'configs/cline.cline_mcp_settings.json', content: '{}' }), 'cline');
  assert.equal(detectClient({ fileName: 'opencode.jsonc', content: '{}' }), 'opencode');
  assert.equal(detectClient({ fileName: 'foo.json', content: '{"mcp":{"servers":{}}}' }), 'opencode');
  assert.equal(detectClient({ fileName: 'foo.json', content: '{"mcp":{"servers":{"x":{"type":"http","url":"https://a.example/mcp"}}}}' }), 'cursor');
  assert.equal(detectClient({ fileName: 'foo.json', content: '{"mcp":{"servers":{"x":{"type":"remote","url":"https://a.example/mcp"}}}}' }), 'opencode');
  assert.equal(detectClient({ fileName: 'foo.json', content: '{"mcp":{"x":1},"servers":{}}' }), 'vscode');
  assert.equal(detectClient({ fileName: 'foo.json', content: '{"mcpServers":{"x":{"httpUrl":"https://a"}}}' }), 'gemini');
  assert.equal(detectClient({ fileName: 'foo.json', content: '{"mcpServers":{"x":{"serverUrl":"https://a"}}}' }), 'windsurf');
  assert.equal(detectClient({ fileName: 'foo.json', content: '{"servers":{}}' }), 'vscode');
  assert.equal(detectClient({ fileName: 'foo.json', content: '{"mcpServers":{}}' }), null);
});

test('URL template validation rejects mixed/unsupported placeholders and validates static defaults/fallbacks', () => {
  assertError('cursor', json({ mcpServers: { x: { url: 'https://${env:HOST}/$MCP_TOKEN' } } }), 'invalid_url');
  assertError('cursor', json({ mcpServers: { x: { url: 'https://${env:HOST}/${input:token}/mcp' } } }), 'invalid_url');
  assertError('claude-code', json({ mcpServers: { x: { type: 'http', url: 'https://${HOST}/${env:TOKEN}/mcp' } } }), 'invalid_url');
  assertError('claude-code', json({ mcpServers: { x: { type: 'http', url: 'https://${HOST}/${UNCLOSED' } } }), 'invalid_url');
  const claudeFallback = validate('claude-code', json({
    mcpServers: { x: { type: 'http', url: '${MCP_URL:-https://safe.example/mcp}?token=abc' } },
  }));
  assert.equal(claudeFallback.valid, true, json(claudeFallback.errors));
  assert.ok(hasCode(claudeFallback.warnings, 'secret_in_url'));
  assertError('claude-code', json({ mcpServers: { x: { type: 'http', url: '${MCP_URL:-http://insecure.example/mcp}' } } }), 'insecure_http');
  assertError('claude-code', json({ mcpServers: { x: { type: 'http', url: '${MCP_URL:-http://insecure.example/mcp}?x=1' } } }), 'insecure_http');
  assertError('claude-code', json({ mcpServers: { x: { type: 'http', url: '${MCP_URL:-https://user:pass@example.com/mcp}' } } }), 'embedded_credentials');
  const geminiFull = validate('gemini', json({ mcpServers: { x: { httpUrl: '${MCP_URL}?token=abc' } } }));
  assert.equal(geminiFull.valid, true, json(geminiFull.errors));
  assert.ok(hasCode(geminiFull.warnings, 'secret_in_url'));
  assertError('vscode', json({
    inputs: [{ type: 'promptString', id: 'endpoint', default: 'http://insecure.example/mcp' }],
    servers: { x: { type: 'http', url: '${input:endpoint}' } },
  }), 'insecure_http');
  assertError('vscode', json({
    inputs: [{ type: 'promptString', id: 'endpoint', default: 'https://user:pass@example.com/mcp' }],
    servers: { x: { type: 'http', url: '${input:endpoint}' } },
  }), 'embedded_credentials');
  assertError('vscode', json({
    inputs: [{ type: 'promptString', id: 'endpoint', default: 'https://default.example/mcp\n' }],
    servers: { x: { type: 'http', url: '${input:endpoint}' } },
  }), 'invalid_url');
  const vscodeDefault = validate('vscode', json({
    inputs: [{ type: 'promptString', id: 'endpoint', default: 'https://default.example/mcp' }],
    servers: { x: { type: 'http', url: '${input:endpoint}' } },
  }));
  assert.equal(vscodeDefault.valid, true, json(vscodeDefault.errors));
  assertError('vscode', json({
    inputs: [{ type: 'not-a-type', id: 'endpoint' }],
    servers: { x: { type: 'http', url: 'https://a.example/mcp' } },
  }), 'invalid_inputs');
  assertError('vscode', json({
    inputs: [{ type: 'promptString', id: 'endpoint', default: 42 }],
    servers: { x: { type: 'http', url: 'https://a.example/mcp' } },
  }), 'invalid_inputs');
});

test('Codex headers are validated once and cannot duplicate across or within maps', () => {
  const literal = validate('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nhttp_headers = { Authorization = "Bearer literal-token" }\n', 'config.toml');
  assert.equal(literal.valid, true);
  assert.equal(literal.warnings.filter((item) => item.code === 'literal_auth_header').length, 1);
  const invalid = validate('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nhttp_headers = { Authorization = "Bearer bad\\u0000value" }\n', 'config.toml');
  assert.equal(invalid.valid, false);
  assert.equal(invalid.errors.filter((item) => item.code === 'invalid_header_value').length, 1);
  assertError('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nhttp_headers = { Authorization = "Bearer a" }\nenv_http_headers = { authorization = "TOKEN" }\n', 'duplicate_header_name', 'config.toml');
  assertError('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nenv_http_headers = { Authorization = "A", authorization = "B" }\n', 'duplicate_header_name', 'config.toml');
  const redundantEnv = validate('codex', '[mcp_servers.x]\nurl = "https://a.example/mcp"\nbearer_token_env_var = "TOKEN"\nenv_http_headers = { Authorization = "AUTH_HEADER" }\n', 'config.toml');
  assert.equal(redundantEnv.valid, true);
  assert.ok(hasCode(redundantEnv.warnings, 'redundant_auth'));
  assertError('codex', '[mcp_servers]\nx.url = "https://a.example/mcp"\n[mcp_servers.x]\nurl = "https://b.example/mcp"\n', 'duplicate_table', 'config.toml');
});

test('disabled flags must be booleans and Windsurf has no type field', () => {
  assertError('cursor', json({ mcpServers: { x: { url: 'https://a.example/mcp', disabled: 'false' } } }), 'invalid_field');
  assertError('vscode', json({ servers: { x: { type: 'http', url: 'https://a.example/mcp', disabled: 'false' } } }), 'invalid_field');
  assertError('windsurf', json({ mcpServers: { x: { serverUrl: 'https://a.example/mcp', disabled: 0 } } }), 'invalid_field');
  assertError('cline', json({ mcpServers: { x: { type: 'streamableHttp', url: 'https://a.example/mcp', disabled: 'no' } } }), 'invalid_field');
  assertError('cline', json({ mcpServers: { x: { transport: { type: 'streamableHttp', url: 'https://a.example/mcp' }, disabled: 'no' } } }), 'invalid_field');
  const windsurfType = validate('windsurf', json({ mcpServers: { x: { serverUrl: 'https://a.example/mcp', type: 'sse' } } }));
  assert.equal(windsurfType.valid, true);
  assert.ok(hasCode(windsurfType.warnings, 'unknown_key'));
  const claudeDisabled = validate('claude-code', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', disabled: true } } }));
  assert.equal(claudeDisabled.valid, true);
  assert.equal(claudeDisabled.servers[0].disabled, false);
  assert.ok(hasCode(claudeDisabled.warnings, 'unknown_key'));
});

test('headers reject non-Latin-1 characters and control characters without echoing values, and server names reject controls', () => {
  const secret = 'unicode-header-secret-123';
  const nonLatin = validate('claude-code', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { 'X-Test': secret + 'тест' } } } }));
  assert.equal(nonLatin.valid, false);
  assert.ok(hasCode(nonLatin.errors, 'invalid_header_value'));
  assert.equal(JSON.stringify(nonLatin).includes(secret), false);
  assertError('claude-code', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { 'X-Test': 'bad\u009bvalue' } } } }), 'invalid_header_value');
  const latin1 = validate('claude-code', json({ mcpServers: { x: { type: 'http', url: 'https://a.example/mcp', headers: { 'X-Test': 'café' } } } }));
  assert.equal(latin1.valid, true, json(latin1.errors));
  assertError('cursor', json({ mcpServers: { 'evil\nname': { url: 'https://a.example/mcp' } } }), 'invalid_server_name');
  assertError('cursor', json({ mcpServers: { 'evil\u001bname': { url: 'https://a.example/mcp' } } }), 'invalid_server_name');
});
