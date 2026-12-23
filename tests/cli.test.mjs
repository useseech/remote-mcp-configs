import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateConfig } from '../src/generate.mjs';
import { startMockMcpServer } from './helpers/server.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(REPO_ROOT, 'bin', 'mcp-matrix.mjs');

function runCli(args, { input, env = {} } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    input,
    env: { ...process.env, ...env },
  });
}

function runCliAsync(args, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rmc-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('help, version and unknown command exit codes', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /mcp-matrix/);
  assert.match(help.stdout, /validate/);
  const version = runCli(['--version']);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), '0.1.0');
  const unknown = runCli(['wat']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown command "wat"/);
});

test('matrix --json exposes all 8 clients and honest statuses', () => {
  const run = runCli(['matrix', '--json']);
  assert.equal(run.status, 0, run.stderr);
  const data = JSON.parse(run.stdout);
  assert.equal(data.clients.length, 8);
  assert.equal(data.clients.filter((client) => client.status === 'live').length, 6);
  assert.equal(data.clients.filter((client) => client.status === 'docs').length, 2);
  for (const client of data.clients) {
    assert.match(client.statusLabel, client.status === 'live' ? /^Tested live \(/ : /^Per official docs — PR welcome$/);
    assert.equal(client.docsUrl.startsWith('https://'), true);
  }
  assert.equal(data.clients.find((client) => client.id === 'vscode').live, null);
  assert.equal(data.clients.find((client) => client.id === 'openai'), undefined);
});

test('validate --all passes and validate --all --json returns 8 valid results', () => {
  const human = runCli(['validate', '--all']);
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /OK: 8\/8 template configs valid/);
  const jsonRun = runCli(['validate', '--all', '--json']);
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const data = JSON.parse(jsonRun.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.count, 8);
  assert.equal(data.results.length, 8);
  assert.ok(data.results.every((result) => result.valid === true));
});

test('validate supports explicit client, auto-detection, directory-like filenames and stdin', () => {
  const explicit = runCli(['validate', '--client', 'gemini', 'configs/gemini.settings.json', '--json']);
  assert.equal(explicit.status, 0, explicit.stderr);
  const parsed = JSON.parse(explicit.stdout);
  assert.equal(parsed.client, 'gemini');
  assert.equal(parsed.valid, true);
  assert.equal(parsed.servers[0].url, 'https://mcp.example.com/mcp');

  const auto = runCli(['validate', 'configs/windsurf.mcp_config.json']);
  assert.equal(auto.status, 0, auto.stdout + auto.stderr);
  assert.match(auto.stdout, /^OK .* \[windsurf\]/);

  const cursorContent = fs.readFileSync(path.join(REPO_ROOT, 'configs/cursor.mcp.json'), 'utf8');
  const stdin = runCli(['validate', '--client', 'cursor', '-', '--json'], { input: cursorContent });
  assert.equal(stdin.status, 0, stdin.stderr);
  assert.equal(JSON.parse(stdin.stdout).valid, true);
});

test('validate fails with exit 1 on malformed, empty, duplicate-key and schema-broken files', (t) => {
  const dir = tempDir(t);
  const malformed = path.join(dir, 'broken.json');
  fs.writeFileSync(malformed, '{"mcpServers":');
  const malformedRun = runCli(['validate', '--client', 'cursor', malformed, '--json']);
  assert.equal(malformedRun.status, 1);
  const malformedJson = JSON.parse(malformedRun.stdout);
  assert.equal(malformedJson.valid, false);
  assert.equal(malformedJson.errors[0].code, 'parse_error');

  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, '');
  const emptyRun = runCli(['validate', '--client', 'cursor', empty]);
  assert.equal(emptyRun.status, 1);
  assert.match(emptyRun.stdout, /ERROR empty_input/);

  const duplicate = path.join(dir, 'duplicate.json');
  fs.writeFileSync(duplicate, '{"mcpServers":{"a":{"url":"https://a.example/mcp"},"a":{"url":"https://b.example/mcp"}}}');
  const duplicateRun = runCli(['validate', '--client', 'cursor', duplicate, '--json']);
  assert.equal(duplicateRun.status, 1);
  assert.equal(JSON.parse(duplicateRun.stdout).errors[0].code, 'duplicate_key');

  const wrongField = path.join(dir, 'gemini.json');
  fs.writeFileSync(wrongField, JSON.stringify({ mcpServers: { seech: { url: 'https://useseech.com/mcp' } } }));
  const wrongRun = runCli(['validate', '--client', 'gemini', wrongField, '--json']);
  assert.equal(wrongRun.status, 1);
  assert.equal(JSON.parse(wrongRun.stdout).errors[0].code, 'gemini_url_is_sse');
});

test('validate exits 2 on usage, I/O and undetectable client errors', (t) => {
  const missing = runCli(['validate', '--client', 'cursor', 'does-not-exist.json']);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Cannot read/);

  const noClient = runCli(['validate', 'configs/gemini.settings.json', '--client', 'nope']);
  assert.equal(noClient.status, 2);
  assert.match(noClient.stderr, /^error: Unknown client/);
  assert.equal(noClient.stderr.includes('.mjs'), false);
  assert.equal(noClient.stderr.includes('\n    at '), false);

  const noProbeClient = runCli(['probe', '--url', 'https://example.com/mcp', '--client', 'nope']);
  assert.equal(noProbeClient.status, 2);
  assert.match(noProbeClient.stderr, /^error: Unknown client/);
  assert.equal(noProbeClient.stderr.includes('.mjs'), false);

  const dir = tempDir(t);
  const ambiguous = path.join(dir, 'settings.json');
  fs.writeFileSync(ambiguous, '{"mcpServers":{"x":{"url":"https://a.example/mcp"}}}');
  const ambiguousRun = runCli(['validate', ambiguous]);
  assert.equal(ambiguousRun.status, 2);
  assert.match(ambiguousRun.stderr, /Cannot auto-detect client/);

  const unknownFlag = runCli(['validate', '--wat', 'configs/gemini.settings.json']);
  assert.equal(unknownFlag.status, 2);
  assert.match(unknownFlag.stderr, /Unknown flag/);
});

test('generate validates input and produces schema-correct output', () => {
  const ok = runCli(['generate', '--client', 'claude-code', '--name', 'my-server', '--url', 'https://mcp.example.com/mcp', '--token-env', 'MY_TOKEN']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, generateConfig({ client: 'claude-code', name: 'my-server', url: 'https://mcp.example.com/mcp', tokenEnv: 'MY_TOKEN' }));
  const missing = runCli(['generate']);
  assert.equal(missing.status, 2);
  const insecure = runCli(['generate', '--client', 'cursor', '--url', 'http://mcp.example.com/mcp']);
  assert.equal(insecure.status, 2);
  assert.match(insecure.stderr, /https/);
  const badEnv = runCli(['generate', '--client', 'cursor', '--token-env', 'not valid']);
  assert.equal(badEnv.status, 2);
  const badClient = runCli(['generate', '--client', 'nope']);
  assert.equal(badClient.status, 2);
  const controlUrl = runCli(['generate', '--client', 'cursor', '--url', 'https://mcp.example.com/a\nb']);
  assert.equal(controlUrl.status, 2);
});

test('sync --check verifies templates and README blocks', () => {
  const run = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'sync.mjs'), '--check'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /in sync/);
});

test('probe CLI runs a real local HTTP handshake, redacts secrets and handles auth/config failures', async (t) => {
  const secret = 'live-secret-token';
  const server = await startMockMcpServer({ authToken: secret });
  t.after(() => server.close());
  const dir = tempDir(t);

  const ok = await runCliAsync(['probe', '--url', server.url, '--json']);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const okData = JSON.parse(ok.stdout);
  assert.equal(okData.ok, true);
  assert.equal(okData.toolsList.summary.readOnlyHint.false, 1);
  assert.equal(ok.stdout.includes('Authorization'), false);

  const human = await runCliAsync(['probe', '--url', server.url]);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /^OK /);
  assert.match(human.stdout, /readOnlyHint: true=1 false=1/);

  const noAuth = await runCliAsync(['probe', '--url', `${server.base}/auth`, '--json']);
  assert.equal(noAuth.status, 1);
  assert.equal(JSON.parse(noAuth.stdout).error.code, 'auth_required');

  const withAuth = await runCliAsync(['probe', '--url', `${server.base}/auth`, '--header', `Authorization: Bearer ${secret}`, '--json']);
  assert.equal(withAuth.status, 0, withAuth.stderr + withAuth.stdout);
  assert.equal(withAuth.stdout.includes(secret), false);
  assert.equal(JSON.parse(withAuth.stdout).toolsList.summary.total, 4);

  const humanAuth = await runCliAsync(['probe', '--url', `${server.base}/auth`]);
  assert.equal(humanAuth.status, 1);
  assert.match(humanAuth.stdout, /error \[auth_required\]/);
  assert.match(humanAuth.stdout, /hint: Pass the token/);

  const configDir = path.join(dir, 'opencode-local');
  fs.mkdirSync(configDir, { recursive: true });
  const configPath = path.join(configDir, 'opencode.json');
  fs.writeFileSync(configPath, generateConfig({ client: 'opencode', name: 'local', url: `${server.base}/auth`, tokenEnv: 'TEST_TOKEN' }));
  const fromFile = await runCliAsync(['probe', '--client', 'opencode', '--file', configPath, '--json'], { env: { TEST_TOKEN: secret } });
  assert.equal(fromFile.status, 0, fromFile.stderr + fromFile.stdout);
  assert.equal(fromFile.stdout.includes(secret), false);
  assert.equal(JSON.parse(fromFile.stdout).ok, true);
  const lastAuthRequest = server.requests.filter((req) => req.path === '/auth').at(-1);
  assert.equal(lastAuthRequest.headers.authorization, `Bearer ${secret}`);

  const overridePath = path.join(dir, 'override-claude.json');
  fs.writeFileSync(overridePath, JSON.stringify({
    mcpServers: {
      local: {
        type: 'http',
        url: `${server.base}/auth`,
        headers: { Authorization: 'Bearer wrong-token' },
      },
    },
  }));
  const overridden = await runCliAsync([
    'probe', '--client', 'claude-code', '--file', overridePath,
    '--header', `authorization: Bearer ${secret}`, '--json',
  ]);
  assert.equal(overridden.status, 0, overridden.stderr + overridden.stdout);
  assert.equal(overridden.stdout.includes(secret), false);
  assert.equal(JSON.parse(overridden.stdout).headerNames.includes('Authorization'), false);
  assert.deepEqual(JSON.parse(overridden.stdout).headerNames, ['authorization']);

  const missingEnv = await runCliAsync(['probe', '--client', 'opencode', '--file', configPath], { env: { TEST_TOKEN: '' } });
  assert.equal(missingEnv.status, 2);
  assert.match(missingEnv.stderr, /Environment variable TEST_TOKEN is not set/);

  const invalidPath = path.join(dir, 'invalid-claude.json');
  fs.writeFileSync(invalidPath, JSON.stringify({ mcpServers: { seech: { url: 'https://useseech.com/mcp' } } }));
  const invalid = await runCliAsync(['probe', '--client', 'claude-code', '--file', invalidPath, '--json']);
  assert.equal(invalid.status, 1);
  const invalidData = JSON.parse(invalid.stdout);
  assert.equal(invalidData.ok, false);
  assert.equal(invalidData.error.code, 'config_error');
  assert.ok(invalidData.validation.errors.some((item) => item.code === 'missing_type'));

  const inputTemplate = await runCliAsync(['probe', '--client', 'vscode', '--file', 'configs/vscode.mcp.json']);
  assert.equal(inputTemplate.status, 2);
  assert.match(inputTemplate.stderr, /interactive|\$\{input/);

  const placeholder = await runCliAsync(['probe', '--client', 'cline', '--file', 'configs/cline.cline_mcp_settings.json']);
  assert.equal(placeholder.status, 2);
  assert.match(placeholder.stderr, /placeholder/);
});

test('probe CLI rejects bad usage with exit code 2', async () => {
  const cases = [
    ['probe'],
    ['probe', '--url', 'https://mcp.example.com/mcp', '--file', 'configs/cursor.mcp.json'],
    ['probe', '--url', 'http://mcp.example.com/mcp'],
    ['probe', '--url', 'not-a-url'],
    ['probe', '--url', 'https://mcp.example.com/mcp', '--timeout', '0'],
    ['probe', '--url', 'https://mcp.example.com/mcp', '--header', 'broken'],
    ['probe', '--url', 'https://mcp.example.com/mcp', '--header', 'Accept: text/html'],
    ['probe', '--url', 'https://mcp.example.com/mcp', '--header', 'Authorization: Bearer abc '],
    ['probe', '--url', 'https://mcp.example.com/mcp', 'extra'],
    ['matrix', 'extra'],
  ];
  for (const args of cases) {
    const run = await runCliAsync(args);
    assert.equal(run.status, 2, `${args.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, /^error: /);
  }
});

test('human-readable CLI output escapes server/config controlled terminal control characters', async (t) => {
  const server = await startMockMcpServer();
  t.after(() => server.close());
  const human = await runCliAsync(['probe', '--url', `${server.base}/inject-human`]);
  assert.equal(human.status, 0, human.stderr + human.stdout);
  assert.equal(human.stdout.includes('\u001b'), false);
  assert.equal(human.stdout.includes('\r'), false);
  assert.match(human.stdout, /evil\\u001b\[2J\\u001b\[31mFORGED\\r\\nOK https:\/\/trusted/);
  const dir = tempDir(t);
  const hostileConfig = path.join(dir, 'hostile.json');
  fs.writeFileSync(hostileConfig, JSON.stringify({
    mcpServers: { 'evil\u001b[31m\nFORGED': { url: 'https://a.example/mcp' } },
  }));
  const validated = runCli(['validate', '--client', 'cursor', hostileConfig]);
  assert.equal(validated.status, 1);
  assert.equal(validated.stdout.includes('\u001b'), false);
  assert.match(validated.stdout, /ERROR invalid_server_name/);
  assert.match(validated.stdout, /evil\\u001b\[31m\\nFORGED/);
});

test('probe rejects non-Latin-1 headers and overflowing timeouts before any network request', async () => {
  const nonLatin = await runCliAsync(['probe', '--url', 'https://mcp.example.com/mcp', '--header', 'X-Test: тест', '--json']);
  assert.equal(nonLatin.status, 2);
  assert.match(nonLatin.stderr, /ISO-8859-1/);
  assert.equal(nonLatin.stderr.includes('тест'), false);
  const overflow = await runCliAsync(['probe', '--url', 'https://mcp.example.com/mcp', '--timeout', '9999999999', '--json']);
  assert.equal(overflow.status, 2);
  assert.match(overflow.stderr, /2147483647/);
  assert.equal(overflow.stderr.includes('TimeoutOverflowWarning'), false);
});
