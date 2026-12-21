import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLIENTS,
  EXAMPLE_URL,
  STATUS_DOCS,
  STATUS_LIVE,
  VERSION,
  renderClientDetails,
  renderMatrixTable,
  statusLabel,
} from '../src/clients.mjs';
import { exampleOptions, generateConfig } from '../src/generate.mjs';
import { validateConfig } from '../src/validate.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function normalizeEol(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function read(relativePath) {
  return normalizeEol(fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8'));
}

function readBlock(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker);
  assert.notEqual(start, -1, `missing start marker ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker ${endMarker}`);
  assert.ok(end > start);
  return source.slice(start + startMarker.length, end).trim();
}

test('package version matches exported VERSION', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, VERSION);
  assert.equal(pkg.type, 'module');
  assert.ok(Array.isArray(pkg.files));
});

test('README matrix, client details, and template files are generated from the same data', () => {
  const readme = read('README.md');
  assert.equal(readBlock(readme, '<!-- MATRIX:START -->', '<!-- MATRIX:END -->'), renderMatrixTable().trim());
  assert.equal(readBlock(readme, '<!-- CLIENTS:START -->', '<!-- CLIENTS:END -->'), renderClientDetails().trim());
  for (const client of CLIENTS) {
    const expected = generateConfig(exampleOptions(client.id));
    const actual = read(client.exampleFile);
    assert.equal(actual, normalizeEol(expected), `${client.exampleFile} drifted from generateConfig`);
    const result = validateConfig({ client: client.id, content: actual, fileName: client.exampleFile });
    assert.equal(result.valid, true, `${client.id} template invalid: ${JSON.stringify(result.errors)}`);
    assert.equal(result.servers[0].url, EXAMPLE_URL);
  }
});

test('status labels are honest and backed by docs/TESTED.md evidence', () => {
  const readme = read('README.md');
  const tested = read('docs/TESTED.md');
  assert.match(readme, /Tested live \(/);
  assert.match(readme, /Per official docs — PR welcome/);
  let liveCount = 0;
  let docsCount = 0;
  for (const client of CLIENTS) {
    assert.ok([STATUS_LIVE, STATUS_DOCS].includes(client.status), `${client.id} has unknown status`);
    const label = statusLabel(client);
    if (client.status === STATUS_LIVE) {
      liveCount += 1;
      assert.ok(client.live, `${client.id} is live without evidence`);
      assert.match(client.live.version, /^\d+\.\d+\.\d+/);
      assert.equal(client.live.date, '2026-12-21');
      assert.ok(['handshake', 'config'].includes(client.live.mode));
      assert.ok(client.live.scope.length > 20);
      assert.equal(label, `Tested live (${client.live.mode}, v${client.live.version})`);
      assert.ok(tested.includes(client.id), `docs/TESTED.md does not mention live client ${client.id}`);
      assert.ok(tested.includes(client.live.version), `docs/TESTED.md does not mention version ${client.live.version}`);
    } else {
      docsCount += 1;
      assert.equal(client.live, null);
      assert.equal(label, 'Per official docs — PR welcome');
      assert.ok(tested.includes(client.id), `docs/TESTED.md does not mention docs-only client ${client.id}`);
    }
    assert.ok(readme.includes(label), `README missing status label for ${client.id}`);
  }
  assert.equal(liveCount, 6);
  assert.equal(docsCount, 2);
  assert.match(tested, /## Docs-only clients/);
  assert.match(tested, /not run/i);
});

test('docs cover the advertised real bugs and sources', () => {
  const bugs = read('docs/BUGS.md');
  for (const term of ['httpUrl', 'serverUrl', 'PowerShell', 'Cloudflare', 'ToolAnnotations', 'mcp.servers', 'mcpServers']) {
    assert.ok(bugs.includes(term), `docs/BUGS.md missing ${term}`);
  }
  const readme = read('README.md');
  for (const client of CLIENTS) {
    assert.ok(readme.includes(client.docsUrl), `README missing docs URL for ${client.id}`);
    assert.match(client.docsUrl, /^https:\/\//);
  }
  assert.ok(readme.includes(EXAMPLE_URL));
  assert.ok(readme.includes('docs/BUGS.md'));
  assert.ok(readme.includes('docs/TESTED.md'));
  assert.equal((readme.match(/seech/gi) || []).length, 1, 'README should mention Seech only in the footer attribution');
  assert.match(readme.trim().split('\n').at(-1), /^Maintained by Seech — live ADR registry for coding agents over read-only MCP\.$/);
});

function walkFiles(dir, relative = '') {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full, rel));
    else files.push(rel);
  }
  return files;
}

test('repository contains no local profile paths or credential patterns', () => {
  const patterns = [
    ['real Seech token', new RegExp('seech_mcp_' + '[A-Za-z0-9_-]{43}')],
    ['GitHub token', /ghp_[A-Za-z0-9]{20,}/],
    ['OpenAI-style key', /sk-[A-Za-z0-9]{20,}/],
    ['AWS access key', /AKIA[0-9A-Z]{16}/],
    ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['local Windows profile path', /C:\\Users\\[^\s"']+/i],
    ['local Unix home path', /\/(?:Users|home)\/[A-Za-z0-9._-]+\//],
  ];
  for (const file of walkFiles(REPO_ROOT)) {
    const content = read(file);
    for (const [label, pattern] of patterns) {
      assert.equal(pattern.test(content), false, `${file} looks like it contains a ${label}`);
    }
  }
});
