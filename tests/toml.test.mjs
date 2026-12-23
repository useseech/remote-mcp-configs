import test from 'node:test';
import assert from 'node:assert/strict';
import { parseToml } from '../src/toml.mjs';
import { ConfigParseError } from '../src/jsonc.mjs';

test('parseToml parses Codex-style tables, inline tables, arrays and comments', () => {
  const source = `
# comment
model = "gpt-6-luna"
notify = [ "a.exe", "turn-ended" ]
flag = true
count = 12

[mcp_servers.seech]
url = "https://useseech.com/mcp"
bearer_token_env_var = "SEECH_MCP_TOKEN"
http_headers = { "Authorization" = "Bearer <TOKEN>", "X-Test" = "yes" }
enabled_tools = ["search", "get"]

[projects.'C:\\work\\app']
trust_level = 'trusted'
`;
  const value = parseToml(source, { fileName: 'config.toml' });
  assert.equal(value.model, 'gpt-6-luna');
  assert.deepEqual(value.notify, ['a.exe', 'turn-ended']);
  assert.equal(value.flag, true);
  assert.equal(value.count, 12);
  assert.equal(value.mcp_servers.seech.url, 'https://useseech.com/mcp');
  assert.equal(value.mcp_servers.seech.http_headers.Authorization, 'Bearer <TOKEN>');
  assert.deepEqual(value.mcp_servers.seech.enabled_tools, ['search', 'get']);
  assert.equal(value.projects['C:\\work\\app'].trust_level, 'trusted');
});

test('parseToml handles quoted table keys with dots and hyphens', () => {
  const value = parseToml('[hooks.state."tokeneconomizer:hooks/codex.json:stop:0"]\ntrusted_hash = "sha256:abc"\n');
  assert.equal(value.hooks.state['tokeneconomizer:hooks/codex.json:stop:0'].trusted_hash, 'sha256:abc');
});

test('parseToml rejects duplicate keys and tables', () => {
  assert.throws(
    () => parseToml('[mcp_servers.seech]\nurl = "https://a.example/mcp"\nurl = "https://b.example/mcp"\n', { fileName: 'dup.toml' }),
    (error) => error instanceof ConfigParseError && error.code === 'duplicate_key' && /Duplicate key/.test(error.message),
  );
  assert.throws(
    () => parseToml('[mcp_servers.seech]\nurl = "https://a.example/mcp"\n[mcp_servers.seech]\nurl = "https://b.example/mcp"\n'),
    (error) => error.code === 'duplicate_table',
  );
  assert.throws(
    () => parseToml('[mcp_servers]\nseech = "not a table"\n[mcp_servers.seech]\nurl = "x"\n'),
    (error) => error.code === 'table_conflict',
  );
});

test('parseToml defines __proto__ keys as own data properties without polluting prototypes', () => {
  const value = parseToml('["__proto__"]\npolluted = true\n[nested.__proto__]\nx = 1\n');
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.prototype.x, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(value, '__proto__'), true);
  assert.equal(value.__proto__.polluted, true);
  assert.equal(value.nested.__proto__.x, 1);
  assert.equal(Object.getPrototypeOf(value.nested), Object.prototype);
});

test('parseToml rejects malformed input cleanly', () => {
  assert.deepEqual(parseToml(''), {});
  assert.deepEqual(parseToml('# only a comment\n'), {});
  assert.throws(() => parseToml('[mcp_servers.seech\nurl = "x"'), (error) => error.code === 'parse_error');
  assert.throws(() => parseToml('url "x"'), (error) => error.code === 'parse_error');
  assert.throws(() => parseToml('url = "unterminated'), (error) => error.code === 'parse_error');
  assert.throws(() => parseToml('[[mcp_servers]]\n'), (error) => error.code === 'unsupported_syntax');
  assert.throws(() => parseToml('[mcp_servers.seech]\nurl = "x" junk\n'), (error) => error.code === 'parse_error');
  assert.throws(() => parseToml('x = { a = 1, }'), (error) => error.code === 'parse_error');
  assert.throws(
    () => parseToml('secret = bare-super-secret-value\n'),
    (error) => error.code === 'parse_error' && !error.message.includes('bare-super-secret-value'),
  );
  const numbers = parseToml('a = 1_000\nb = 1.5e-2\nc = -0\n');
  assert.equal(numbers.a, 1000);
  assert.equal(numbers.b, 0.015);
  assert.ok(Object.is(numbers.c, -0));
  for (const invalid of ['x = 01\n', 'x = 1__2\n', 'x = 1_\n', 'x = 00.5\n']) {
    assert.throws(() => parseToml(invalid), (error) => error.code === 'parse_error', invalid.trim());
  }
  assert.throws(
    () => parseToml('x = ' + '['.repeat(300) + ']'.repeat(300)),
    (error) => error.code === 'nesting_too_deep',
  );
});

test('parseToml rejects conflicting table redefinitions and preserves valid dotted-table merges', () => {
  const invalid = [
    'a.b = 1\n[a]\nc = 2',
    '[a.b]\nc = 2\n[a]\nb.d = 3',
    '[a]\nb = {c=1}\n[a.b]\nd = 2',
    '[a]\nb.c = 1\n[a.b]\nd = 2',
    '[a.b]\nc = 1\n[a]\nb.d = 2',
    'a = {b=1}\n[a]\nc = 2',
    'a = [1]\n[a]\nb = 2',
    't = { a = { b = 1 }, a.c = 2 }',
    't = { a = 1, a.b = 2 }',
    't = { a.b = 1, a = 2 }',
  ];
  for (const source of invalid) {
    assert.throws(
      () => parseToml(source),
      (error) => error instanceof ConfigParseError && ['duplicate_table', 'table_conflict', 'duplicate_key', 'parse_error'].includes(error.code),
      JSON.stringify(source),
    );
  }
  const valid = [
    ['a.b = 1\n[a.c]\nd = 2', { a: { b: 1, c: { d: 2 } } }],
    ['[a.b.c]\nx = 1\n[a]\nb.d = 2', { a: { b: { c: { x: 1 }, d: 2 } } }],
    ['[a.b.c]\nx = 1\n[a.b]\nd = 2', { a: { b: { c: { x: 1 }, d: 2 } } }],
    ['[a]\nb.c = 1\nb.d = 2', { a: { b: { c: 1, d: 2 } } }],
    ['t = { a.b = 1, a.c = 2 }', { t: { a: { b: 1, c: 2 } } }],
    ['a = {b.c=1}', { a: { b: { c: 1 } } }],
  ];
  for (const [source, expected] of valid) {
    assert.deepEqual(parseToml(source), expected, JSON.stringify(source));
  }
});
