#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderClientDetails, renderMatrixTable } from '../src/clients.mjs';
import { CLIENTS } from '../src/clients.mjs';
import { exampleOptions, generateConfig } from '../src/generate.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');
const problems = [];

function normalizeEol(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function syncFile(relativePath, expected) {
  const fullPath = path.join(REPO_ROOT, relativePath);
  const current = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : null;
  if (current !== null && normalizeEol(current) === normalizeEol(expected)) return;
  if (checkOnly) {
    problems.push(`${relativePath} is out of sync`);
  } else {
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, expected, 'utf8');
    process.stdout.write(`updated ${relativePath}\n`);
  }
}

for (const client of CLIENTS) {
  syncFile(client.exampleFile, generateConfig(exampleOptions(client.id)));
}

const readmePath = path.join(REPO_ROOT, 'README.md');
if (!fs.existsSync(readmePath)) {
  problems.push('README.md is missing');
} else {
  const original = fs.readFileSync(readmePath, 'utf8');
  function replaceBlock(source, startMarker, endMarker, body, label) {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker);
    if (start === -1 || end === -1 || end < start) {
      problems.push(`README.md is missing markers for ${label}`);
      return source;
    }
    const before = source.slice(0, start + startMarker.length);
    const after = source.slice(end);
    return `${before}\n${body}\n${after}`;
  }
  let updated = original;
  updated = replaceBlock(updated, '<!-- MATRIX:START -->', '<!-- MATRIX:END -->', renderMatrixTable(), 'matrix');
  updated = replaceBlock(updated, '<!-- CLIENTS:START -->', '<!-- CLIENTS:END -->', renderClientDetails(), 'client details');
  if (normalizeEol(updated) !== normalizeEol(original)) {
    if (checkOnly) {
      problems.push('README.md generated blocks are out of sync');
    } else {
      fs.writeFileSync(readmePath, normalizeEol(updated), 'utf8');
      process.stdout.write('updated README.md\n');
    }
  }
}

if (checkOnly) {
  if (problems.length) {
    for (const problem of problems) process.stderr.write(`out of sync: ${problem}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`OK: ${CLIENTS.length} template configs and README blocks are in sync\n`);
  }
} else {
  process.stdout.write(`synced ${CLIENTS.length} template configs and README blocks\n`);
}
