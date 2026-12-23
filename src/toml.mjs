import { ConfigParseError } from './jsonc.mjs';

/**
 * Small TOML parser for Codex config files.
 * Supports tables, dotted/quoted keys, strings, booleans, numbers, arrays,
 * inline tables and comments. It intentionally rejects syntax it does not
 * understand instead of guessing.
 */
export function parseToml(input, { fileName = '<input>' } = {}) {
  if (typeof input !== 'string') {
    throw new TypeError('parseToml expects a string');
  }
  const source = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const maxDepth = 256;
  let depth = 0;
  let index = 0;

  function position(offset = index) {
    let line = 1;
    let column = 1;
    for (let i = 0; i < offset && i < source.length; i += 1) {
      if (source[i] === '\n') {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
    }
    return { line, column };
  }

  function fail(message, { code = 'parse_error', path = '$', offset = index } = {}) {
    const { line, column } = position(offset);
    throw new ConfigParseError(`${fileName}:${line}:${column}: ${message}`, {
      code,
      line,
      column,
      path,
    });
  }

  function skipInlineSpace() {
    while (source[index] === ' ' || source[index] === '\t') index += 1;
  }

  function skipComment() {
    if (source[index] === '#') {
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
    }
  }

  function expectLineEnd() {
    skipInlineSpace();
    skipComment();
    if (index >= source.length) return;
    if (source[index] === '\r') index += 1;
    if (source[index] === '\n') {
      index += 1;
      return;
    }
    fail('Expected a newline after value');
  }

  function skipWhitespaceAndComments() {
    for (;;) {
      const ch = source[index];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        index += 1;
        continue;
      }
      if (ch === '#') {
        skipComment();
        continue;
      }
      break;
    }
  }

  function parseBasicString(path) {
    const start = index;
    const multiline = source.startsWith('"""', index);
    index += multiline ? 3 : 1;
    if (multiline && source[index] === '\r' && source[index + 1] === '\n') index += 2;
    else if (multiline && source[index] === '\n') index += 1;
    let result = '';
    while (index < source.length) {
      if (multiline && source.startsWith('"""', index)) {
        index += 3;
        return result;
      }
      const ch = source[index];
      if (!multiline && ch === '"') {
        index += 1;
        return result;
      }
      if (!multiline && (ch === '\n' || ch === '\r')) {
        fail('Unterminated string', { path, offset: start });
      }
      if (ch === '\\') {
        index += 1;
        const esc = source[index];
        const simple = {
          b: '\b',
          t: '\t',
          n: '\n',
          f: '\f',
          r: '\r',
          '"': '"',
          '\\': '\\',
        };
        if (Object.prototype.hasOwnProperty.call(simple, esc)) {
          result += simple[esc];
          index += 1;
          continue;
        }
        if (esc === 'u' || esc === 'U') {
          const length = esc === 'u' ? 4 : 8;
          const hex = source.slice(index + 1, index + 1 + length);
          if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(hex)) {
            fail(`Invalid \\${esc} escape`, { path });
          }
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint > 0x10ffff) fail('Unicode escape out of range', { path });
          result += String.fromCodePoint(codePoint);
          index += 1 + length;
          continue;
        }
        if (multiline && (esc === '\n' || esc === '\r' || esc === ' ' || esc === '\t')) {
          while (source[index] === ' ' || source[index] === '\t' || source[index] === '\n' || source[index] === '\r') {
            index += 1;
          }
          continue;
        }
        fail(`Unsupported escape sequence "\\${esc}"`, { path });
      }
      result += ch;
      index += 1;
    }
    fail('Unterminated string', { path, offset: start });
  }

  function parseLiteralString(path) {
    const start = index;
    const multiline = source.startsWith("'''", index);
    index += multiline ? 3 : 1;
    if (multiline && source[index] === '\r' && source[index + 1] === '\n') index += 2;
    else if (multiline && source[index] === '\n') index += 1;
    const endMarker = multiline ? "'''" : "'";
    const end = source.indexOf(endMarker, index);
    if (end === -1) {
      fail('Unterminated literal string', { path, offset: start });
    }
    const value = source.slice(index, end);
    if (!multiline && (value.includes('\n') || value.includes('\r'))) {
      fail('Unterminated literal string', { path, offset: start });
    }
    index = end + endMarker.length;
    return value;
  }

  function parseKeySegment(path) {
    skipInlineSpace();
    const ch = source[index];
    if (ch === '"') return parseBasicString(path);
    if (ch === "'") return parseLiteralString(path);
    const match = /^[A-Za-z0-9_-]+/.exec(source.slice(index));
    if (!match) {
      fail('Expected a TOML key', { path });
    }
    index += match[0].length;
    return match[0];
  }

  function parseKeyPath(path) {
    const segments = [];
    for (;;) {
      segments.push(parseKeySegment(path));
      skipInlineSpace();
      if (source[index] === '.') {
        index += 1;
        continue;
      }
      break;
    }
    return segments;
  }

  function parseArray(path) {
    index += 1; // [
    const result = [];
    for (;;) {
      skipWhitespaceAndComments();
      if (source[index] === ']') {
        index += 1;
        return result;
      }
      result.push(parseValue(`${path}[${result.length}]`));
      skipWhitespaceAndComments();
      if (source[index] === ',') {
        index += 1;
        continue;
      }
      if (source[index] === ']') {
        index += 1;
        return result;
      }
      fail('Expected "," or "]" in array', { path });
    }
  }

  function parseInlineTable(path) {
    index += 1; // {
    const result = {};
    const localKinds = new Map();
    let first = true;
    for (;;) {
      skipInlineSpace();
      if (source[index] === '}') {
        index += 1;
        return result;
      }
      if (!first) {
        if (source[index] !== ',') {
          fail('Expected "," or "}" in inline table', { path });
        }
        index += 1;
        skipInlineSpace();
        if (source[index] === '}') {
          fail('Trailing comma is not allowed in TOML inline tables', { path });
        }
      }
      first = false;
      const keyPath = parseKeyPath(path);
      skipInlineSpace();
      if (source[index] !== '=') {
        fail('Expected "=" in inline table', { path });
      }
      index += 1;
      skipInlineSpace();
      const value = parseValue(`${path}.${keyPath.join('.')}`);
      assignDottedPath(result, localKinds, [], keyPath, value);
    }
  }

  function parseBareValue(path) {
    const start = index;
    while (index < source.length && !/[ \t\r\n,\]}#]/.test(source[index])) index += 1;
    const token = source.slice(start, index);
    if (!token) fail('Expected a value', { path });
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (/^[+-]?(?:0|[1-9](?:_?\d)*)$/.test(token)) return Number(token.replace(/_/g, ''));
    if (/^[+-]?(?:0|[1-9](?:_?\d)*)(?:(?:\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?|[eE][+-]?\d(?:_?\d)*)$/.test(token)) return Number(token.replace(/_/g, ''));
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(token)) return token;
    fail('Unsupported bare TOML value (strings must be quoted; value omitted to avoid echoing secrets)', { path, offset: start });
  }

  function parseValue(path) {
    const ch = source[index];
    if (ch === '"') return parseBasicString(path);
    if (ch === "'") return parseLiteralString(path);
    if (ch === '[' || ch === '{') {
      depth += 1;
      if (depth > maxDepth) fail('Maximum nesting depth exceeded', { code: 'nesting_too_deep', path });
      const value = ch === '[' ? parseArray(path) : parseInlineTable(path);
      depth -= 1;
      return value;
    }
    return parseBareValue(path);
  }

  function defineOwn(target, key, value) {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  const pathKey = (segments) => JSON.stringify(segments);

  function assignDottedPath(target, kinds, prefixPath, keyPath, value) {
    let cursor = target;
    for (let i = 0; i < keyPath.length - 1; i += 1) {
      const segment = keyPath[i];
      const segmentPath = prefixPath.concat(keyPath.slice(0, i + 1));
      const segmentKey = pathKey(segmentPath);
      if (!Object.prototype.hasOwnProperty.call(cursor, segment)) {
        const table = {};
        defineOwn(cursor, segment, table);
        kinds.set(segmentKey, 'dotted');
        cursor = table;
        continue;
      }
      const existing = cursor[segment];
      if (existing === null || typeof existing !== 'object' || Array.isArray(existing)) {
        fail(`Key "${segment}" is not a table`, { path: segmentPath.join('.') });
      }
      const kind = kinds.get(segmentKey);
      if (!kind || kind === 'explicit' || kind === 'inline' || kind === 'value') {
        fail(`Cannot add dotted key "${keyPath.join('.')}" through table "${segmentPath.join('.')}"`, {
          code: 'table_conflict',
          path: segmentPath.join('.'),
        });
      }
      if (kind === 'implicit') kinds.set(segmentKey, 'dotted');
      cursor = existing;
    }
    const last = keyPath[keyPath.length - 1];
    const fullPath = prefixPath.concat(keyPath);
    if (Object.prototype.hasOwnProperty.call(cursor, last)) {
      fail(`Duplicate key "${keyPath.join('.')}"`, {
        code: 'duplicate_key',
        path: fullPath.join('.'),
      });
    }
    defineOwn(cursor, last, value);
    kinds.set(pathKey(fullPath), value !== null && typeof value === 'object' && !Array.isArray(value) ? 'inline' : 'value');
  }

  function resolveHeaderTable(root, keyPath, headerStart) {
    let cursor = root;
    for (let i = 0; i < keyPath.length; i += 1) {
      const segment = keyPath[i];
      const isLast = i === keyPath.length - 1;
      const segmentPath = keyPath.slice(0, i + 1);
      const segmentKey = pathKey(segmentPath);
      const kind = tableKinds.get(segmentKey);
      if (!Object.prototype.hasOwnProperty.call(cursor, segment)) {
        const table = {};
        defineOwn(cursor, segment, table);
        tableKinds.set(segmentKey, isLast ? 'explicit' : 'implicit');
        cursor = table;
        continue;
      }
      const existing = cursor[segment];
      if (existing === null || typeof existing !== 'object' || Array.isArray(existing)) {
        fail(`Cannot define table "${keyPath.join('.')}": key "${segment}" is not a table`, {
          code: 'table_conflict',
          path: keyPath.join('.'),
          offset: headerStart,
        });
      }
      if (kind === 'inline' || kind === 'value') {
        fail(`Cannot define table "${keyPath.join('.')}": key "${segment}" is an inline table or value`, {
          code: 'table_conflict',
          path: keyPath.join('.'),
          offset: headerStart,
        });
      }
      if (isLast) {
        if (kind === 'implicit') {
          tableKinds.set(segmentKey, 'explicit');
          cursor = existing;
          continue;
        }
        fail(`Duplicate table [${keyPath.join('.')}]`, {
          code: 'duplicate_table',
          path: keyPath.join('.'),
          offset: headerStart,
        });
      }
      cursor = existing;
    }
    return cursor;
  }

  const root = {};
  const tableKinds = new Map();
  let current = root;
  const currentPath = [];

  while (true) {
    skipWhitespaceAndComments();
    if (index >= source.length) break;
    if (source[index] === '[') {
      if (source[index + 1] === '[') {
        fail('Arrays of tables are not supported', { code: 'unsupported_syntax' });
      }
      const headerStart = index;
      index += 1;
      const keyPath = parseKeyPath('$');
      skipInlineSpace();
      if (source[index] !== ']') {
        fail('Expected "]" after table header', { path: keyPath.join('.') });
      }
      index += 1;
      expectLineEnd();
      current = resolveHeaderTable(root, keyPath, headerStart);
      currentPath.length = 0;
      currentPath.push(...keyPath);
      continue;
    }
    const keyPath = parseKeyPath('$');
    skipInlineSpace();
    if (source[index] !== '=') {
      fail(`Expected "=" after key "${keyPath.join('.')}"`, { path: keyPath.join('.') });
    }
    index += 1;
    skipInlineSpace();
    const value = parseValue('$');
    assignDottedPath(current, tableKinds, currentPath, keyPath, value);
    expectLineEnd();
  }

  return root;
}
