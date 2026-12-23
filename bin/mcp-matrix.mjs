#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENTS, VERSION, getClient, renderMatrixTable, statusLabel } from '../src/clients.mjs';
import { generateConfig } from '../src/generate.mjs';
import { ConfigProbeError, ProbeInputError, loadProbeTargetFromConfig, parseHeaderArg, probeMcp, validateProbeUrl } from '../src/probe.mjs';
import { detectClient, validateConfig } from '../src/validate.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const TERMINAL_ESCAPES = {
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
  '\b': '\\b',
  '\f': '\\f',
};

function safeTerminal(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (ch) => (
    TERMINAL_ESCAPES[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  ));
}

function printHelp() {
  process.stdout.write(`mcp-matrix ${VERSION} — remote Streamable HTTP MCP config validator and probe

Usage:
  mcp-matrix matrix [--json]
  mcp-matrix validate [--client <id|auto>] <file|-> [--json]
  mcp-matrix validate --all [--json]
  mcp-matrix generate --client <id> [--name <name>] [--url <url>] [--token-env <ENV>]
  mcp-matrix probe (--url <url> [--header "Name: Value"]... | --client <id|auto> --file <file|-> [--server <name>])
                   [--header "Name: Value"]... [--timeout <ms>] [--json]

Clients: ${CLIENTS.map((client) => client.id).join(', ')}
Exit codes: 0 ok; 1 invalid config or failed probe; 2 usage or I/O error.
`);
}

function parseArgs(argv, { booleans = [], values = [], multi = [] } = {}) {
  const flags = {};
  const positional = [];
  const booleanSet = new Set(booleans);
  const valueSet = new Set(values);
  const multiSet = new Set(multi);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (booleanSet.has(name)) {
      if (eq !== -1) throw new UsageError(`Flag --${name} does not take a value.`);
      flags[name] = true;
      continue;
    }
    if (valueSet.has(name) || multiSet.has(name)) {
      let value;
      if (eq !== -1) {
        value = token.slice(eq + 1);
      } else {
        value = argv[i + 1];
        if (value === undefined) throw new UsageError(`Flag --${name} requires a value.`);
        i += 1;
      }
      if (multiSet.has(name)) {
        if (!flags[name]) flags[name] = [];
        flags[name].push(value);
      } else {
        if (flags[name] !== undefined) throw new UsageError(`Flag --${name} was passed more than once.`);
        flags[name] = value;
      }
      continue;
    }
    throw new UsageError(`Unknown flag --${name}. Run "mcp-matrix --help".`);
  }
  return { flags, positional };
}

function readInput(filePath) {
  try {
    if (filePath === '-') return fs.readFileSync(0, 'utf8');
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new UsageError(`Cannot read ${filePath}: ${error.message}`);
  }
}

function setHeader(target, name, value) {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(target)) {
    if (existing.toLowerCase() === lower) delete target[existing];
  }
  target[name] = value;
}

function mergeHeaders(base, overrides) {
  const merged = Object.create(null);
  for (const [name, value] of Object.entries(base || {})) merged[name] = value;
  for (const [name, value] of Object.entries(overrides || {})) setHeader(merged, name, value);
  return merged;
}

function displayUrlSafe(url) {
  if (typeof url !== 'string') return '(missing)';
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '(invalid URL)';
  }
}

function printValidationHuman(result) {
  const label = result.valid ? 'OK' : 'INVALID';
  process.stdout.write(`${label} ${safeTerminal(result.fileName)} [${safeTerminal(result.client)}] (${result.servers.length} server(s))\n`);
  for (const server of result.servers) {
    const auth = server.bearerTokenEnvVar ? `bearer env ${safeTerminal(server.bearerTokenEnvVar)}` : (server.headers.length ? `headers: ${server.headers.map(safeTerminal).join(', ')}` : 'no headers');
    process.stdout.write(`  server "${safeTerminal(server.name)}": ${safeTerminal(server.transport)} ${safeTerminal(displayUrlSafe(server.url))} [${safeTerminal(server.variant)}; ${auth}]\n`);
  }
  for (const note of result.notes) process.stdout.write(`  note: ${safeTerminal(note)}\n`);
  for (const warning of result.warnings) {
    process.stdout.write(`  WARN ${safeTerminal(warning.code)} at ${safeTerminal(warning.path)}: ${safeTerminal(warning.message)}${warning.hint ? ` (${safeTerminal(warning.hint)})` : ''}\n`);
  }
  for (const error of result.errors) {
    process.stdout.write(`  ERROR ${safeTerminal(error.code)} at ${safeTerminal(error.path)}: ${safeTerminal(error.message)}${error.hint ? ` (${safeTerminal(error.hint)})` : ''}\n`);
  }
}

function resolveClientForInput({ client, fileName, content }) {
  if (client && client !== 'auto') {
    getClient(client);
    return client;
  }
  const detected = detectClient({ fileName, content });
  if (!detected) {
    throw new UsageError(`Cannot auto-detect client for ${fileName}. Pass --client <${CLIENTS.map((item) => item.id).join('|')}>.`);
  }
  return detected;
}

function cmdMatrix(argv) {
  const { flags, positional } = parseArgs(argv, { booleans: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(renderMatrixTable() + '\n');
    return 0;
  }
  if (positional.length) throw new UsageError('matrix does not accept positional arguments.');
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1,
      clients: CLIENTS.map((client) => ({
        id: client.id,
        name: client.name,
        format: client.format,
        configFiles: client.configFiles,
        docsUrl: client.docsUrl,
        envSyntax: client.envSyntax,
        status: client.status,
        statusLabel: statusLabel(client),
        live: client.live,
        table: client.table,
        exampleFile: client.exampleFile,
      })),
    }, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`${renderMatrixTable()}\n\nStatus legend: "Tested live" means we ran that client CLI in this repository's environment; see docs/TESTED.md. "Per official docs — PR welcome" means schema checked against linked docs only.\n`);
  return 0;
}

function validateOne({ client, fileName, content }) {
  const resolved = resolveClientForInput({ client, fileName, content });
  return validateConfig({ client: resolved, content, fileName });
}

function cmdValidate(argv) {
  const { flags, positional } = parseArgs(argv, {
    booleans: ['json', 'all', 'help'],
    values: ['client'],
  });
  if (flags.help) {
    process.stdout.write('Usage: mcp-matrix validate [--client <id|auto>] <file|-> [--json]\n       mcp-matrix validate --all [--json]\n');
    return 0;
  }
  if (flags.all) {
    if (positional.length) throw new UsageError('validate --all does not accept a file argument.');
    if (flags.client) throw new UsageError('validate --all cannot be combined with --client.');
    const results = [];
    for (const client of CLIENTS) {
      const fileName = path.join(REPO_ROOT, client.exampleFile);
      const content = readInput(fileName);
      results.push(validateConfig({ client: client.id, content, fileName: client.exampleFile }));
    }
    const ok = results.every((result) => result.valid);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ schemaVersion: 1, ok, count: results.length, results }, null, 2)}\n`);
    } else {
      for (const result of results) printValidationHuman(result);
      const failed = results.filter((result) => !result.valid).length;
      process.stdout.write(`\n${ok ? 'OK' : 'FAIL'}: ${results.length - failed}/${results.length} template configs valid\n`);
    }
    return ok ? 0 : 1;
  }
  if (positional.length !== 1) throw new UsageError('validate expects exactly one file path (or - for stdin).');
  const fileName = positional[0];
  const content = readInput(fileName);
  const result = validateOne({ client: flags.client || 'auto', fileName, content });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    printValidationHuman(result);
  }
  return result.valid ? 0 : 1;
}

function cmdGenerate(argv) {
  const { flags, positional } = parseArgs(argv, {
    values: ['client', 'name', 'url', 'token-env'],
    booleans: ['help'],
  });
  if (flags.help) {
    process.stdout.write('Usage: mcp-matrix generate --client <id> [--name <name>] [--url <url>] [--token-env <ENV>]\n');
    return 0;
  }
  if (positional.length) throw new UsageError('generate does not accept positional arguments.');
  if (!flags.client) throw new UsageError(`generate requires --client <${CLIENTS.map((item) => item.id).join('|')}>.`);
  try {
    const output = generateConfig({
      client: flags.client,
      name: flags.name,
      url: flags.url,
      tokenEnv: flags['token-env'],
    });
    process.stdout.write(output);
    return 0;
  } catch (error) {
    throw new UsageError(error.message);
  }
}

function printProbeHuman(result) {
  if (result.ok) {
    process.stdout.write(`OK ${safeTerminal(displayUrlSafe(result.url))}\n`);
    process.stdout.write(`  initialize: HTTP ${result.initialize.httpStatus}, protocol ${safeTerminal(result.initialize.protocolVersion)}, session header: ${result.initialize.sessionIdReturned ? 'yes' : 'no'}\n`);
    process.stdout.write(`  initialized: HTTP ${result.initialized.httpStatus}\n`);
    const tools = result.toolsList;
    if (tools?.skipped) {
      process.stdout.write('  tools/list: skipped (server did not advertise tools capability)\n');
    } else if (tools?.summary) {
      const s = tools.summary;
      process.stdout.write(`  tools/list: ${s.total} tool(s) in ${tools.pages} page(s); annotations: ${s.annotated} annotated, ${s.missingAnnotations} missing\n`);
      process.stdout.write(`    readOnlyHint: true=${s.readOnlyHint.true} false=${s.readOnlyHint.false} missing=${s.readOnlyHint.missing} invalid=${s.readOnlyHint.invalid}\n`);
      if (s.issues.length) {
        for (const issue of s.issues.slice(0, 5)) process.stdout.write(`    issue: ${safeTerminal(issue.tool)}: ${safeTerminal(issue.message)}\n`);
      }
      if (tools.truncated) {
        process.stdout.write('    result truncated at probe limit (20 pages / 1000 tools); counts are partial\n');
      }
    }
  } else {
    process.stdout.write(`FAIL ${safeTerminal(displayUrlSafe(result.url))}\n`);
    if (result.error) {
      process.stdout.write(`  error [${safeTerminal(result.error.code)}] at ${safeTerminal(result.error.stage)}: ${safeTerminal(result.error.message)}\n`);
      if (result.error.httpStatus) process.stdout.write(`  httpStatus: ${safeTerminal(result.error.httpStatus)}\n`);
      if (result.error.wwwAuthenticate) process.stdout.write(`  www-authenticate: ${safeTerminal(result.error.wwwAuthenticate)}\n`);
      if (result.error.hint) process.stdout.write(`  hint: ${safeTerminal(result.error.hint)}\n`);
    }
  }
  process.stdout.write(`  cloudflare: detected=${result.cloudflare.detected} challenge=${result.cloudflare.challenge}\n`);
}

async function cmdProbe(argv) {
  const { flags, positional } = parseArgs(argv, {
    booleans: ['json', 'help'],
    values: ['url', 'client', 'file', 'server', 'timeout'],
    multi: ['header'],
  });
  if (flags.help) {
    process.stdout.write('Usage: mcp-matrix probe --url <url> [--header "Name: Value"]... [--timeout <ms>] [--json]\n       mcp-matrix probe --client <id|auto> --file <file|-> [--server <name>] [--header "Name: Value"]... [--timeout <ms>] [--json]\n');
    return 0;
  }
  if (positional.length) throw new UsageError('probe does not accept positional arguments.');
  if (flags.url && flags.file) throw new UsageError('Use either --url or --file, not both.');
  if (!flags.url && !flags.file) throw new UsageError('probe requires --url <url> or --file <path> --client <id>.');
  let timeoutMs = 15000;
  if (flags.timeout !== undefined) {
    timeoutMs = Number(flags.timeout);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new UsageError(`--timeout must be a positive number of milliseconds no greater than ${MAX_TIMEOUT_MS}.`);
    }
  }
  const extraHeaders = Object.create(null);
  for (const raw of flags.header || []) {
    const [name, value] = parseHeaderArg(raw);
    setHeader(extraHeaders, name, value);
  }

  let target;
  if (flags.file) {
    const content = readInput(flags.file);
    const client = resolveClientForInput({ client: flags.client || 'auto', fileName: flags.file, content });
    try {
      const loaded = loadProbeTargetFromConfig({
        client,
        content,
        fileName: flags.file,
        serverName: flags.server,
      });
      target = { url: loaded.url, headers: mergeHeaders(loaded.headers, extraHeaders) };
    } catch (error) {
      if (error instanceof ConfigProbeError) {
        if (flags.json) {
          process.stdout.write(`${JSON.stringify({
            schemaVersion: 1,
            ok: false,
            error: { code: 'config_error', stage: 'validate', message: error.message },
            validation: error.validation || null,
          }, null, 2)}\n`);
        } else {
          process.stderr.write(`INVALID CONFIG: ${safeTerminal(error.message)}\n`);
        }
        return 1;
      }
      throw error;
    }
  } else {
    if (flags.client && flags.client !== 'auto') getClient(flags.client);
    const parsed = validateProbeUrl(flags.url);
    target = { url: parsed.toString(), headers: extraHeaders };
  }

  const result = await probeMcp({ url: target.url, headers: target.headers, timeoutMs });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    printProbeHuman(result);
  }
  return result.ok ? 0 : 1;
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    printHelp();
    return 0;
  }
  if (argv[0] === '--version' || argv[0] === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const command = argv[0];
  const rest = argv.slice(1);
  if (command === 'matrix') return cmdMatrix(rest);
  if (command === 'validate') return cmdValidate(rest);
  if (command === 'generate') return cmdGenerate(rest);
  if (command === 'probe') return cmdProbe(rest);
  throw new UsageError(`Unknown command "${command}". Run "mcp-matrix --help".`);
}

try {
  const code = await main();
  process.exitCode = code;
} catch (error) {
  const known = error instanceof UsageError || error instanceof ProbeInputError || error?.code === 'unknown_client';
  const message = known || !process.env.MCP_MATRIX_DEBUG ? (error?.message || String(error)) : (error?.stack || String(error));
  process.stderr.write(`error: ${safeTerminal(message)}\n`);
  process.exitCode = 2;
}
