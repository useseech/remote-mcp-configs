export class ConfigParseError extends Error {
  constructor(message, { code = 'parse_error', line = 1, column = 1, path = '$' } = {}) {
    super(message);
    this.name = 'ConfigParseError';
    this.code = code;
    this.line = line;
    this.column = column;
    this.path = path;
  }
}

/**
 * Parse JSON with comments and trailing commas, rejecting duplicate object keys.
 * Duplicate keys matter here because JSON.parse silently keeps the last value,
 * which hides copy/paste mistakes such as two servers with the same name.
 */
export function parseJsonc(input, { fileName = '<input>' } = {}) {
  if (typeof input !== 'string') {
    throw new TypeError('parseJsonc expects a string');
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

  function skipTrivia() {
    for (;;) {
      const ch = source[index];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        index += 1;
        continue;
      }
      if (ch === '/' && source[index + 1] === '/') {
        index += 2;
        while (index < source.length && source[index] !== '\n' && source[index] !== '\r') {
          index += 1;
        }
        continue;
      }
      if (ch === '/' && source[index + 1] === '*') {
        const start = index;
        index += 2;
        let closed = false;
        while (index < source.length) {
          if (source[index] === '*' && source[index + 1] === '/') {
            index += 2;
            closed = true;
            break;
          }
          index += 1;
        }
        if (!closed) {
          fail('Unterminated block comment', { code: 'unterminated_comment', offset: start });
        }
        continue;
      }
      break;
    }
  }

  function parseString(path) {
    const start = index;
    if (source[index] !== '"') {
      fail('Expected a double-quoted string', { path });
    }
    index += 1;
    let result = '';
    while (index < source.length) {
      const ch = source[index];
      if (ch === '"') {
        index += 1;
        return result;
      }
      if (ch === '\\') {
        index += 1;
        const esc = source[index];
        if (esc === undefined) {
          fail('Unterminated string escape', { path, offset: start });
        }
        const simple = {
          '"': '"',
          '\\': '\\',
          '/': '/',
          b: '\b',
          f: '\f',
          n: '\n',
          r: '\r',
          t: '\t',
        };
        if (Object.prototype.hasOwnProperty.call(simple, esc)) {
          result += simple[esc];
          index += 1;
          continue;
        }
        if (esc === 'u') {
          const hex = source.slice(index + 1, index + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            fail('Invalid \\u escape', { path });
          }
          result += String.fromCharCode(Number.parseInt(hex, 16));
          index += 5;
          continue;
        }
        fail(`Unsupported escape sequence "\\${esc}"`, { path });
      }
      if (ch.charCodeAt(0) < 0x20) {
        fail('Unescaped control character in string', { path });
      }
      result += ch;
      index += 1;
    }
    fail('Unterminated string', { path, offset: start });
  }

  function parseNumber(path) {
    const start = index;
    const slice = source.slice(index);
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(slice);
    if (!match) {
      fail('Invalid number', { path });
    }
    index += match[0].length;
    const next = source[index];
    if (next && /[A-Za-z0-9._]/.test(next)) {
      fail('Invalid character after number', { path, offset: start });
    }
    return Number(match[0]);
  }

  function parseArray(path) {
    index += 1; // [
    const result = [];
    skipTrivia();
    if (source[index] === ']') {
      index += 1;
      return result;
    }
    for (;;) {
      skipTrivia();
      if (source[index] === ']') {
        index += 1;
        return result; // trailing comma
      }
      result.push(parseValue(`${path}[${result.length}]`));
      skipTrivia();
      if (source[index] === ',') {
        index += 1;
        skipTrivia();
        if (source[index] === ']') {
          index += 1;
          return result;
        }
        continue;
      }
      if (source[index] === ']') {
        index += 1;
        return result;
      }
      fail('Expected "," or "]" in array', { path });
    }
  }

  function parseObject(path) {
    index += 1; // {
    const result = {};
    const seen = new Set();
    skipTrivia();
    if (source[index] === '}') {
      index += 1;
      return result;
    }
    for (;;) {
      skipTrivia();
      if (source[index] === '}') {
        index += 1;
        return result; // trailing comma
      }
      if (source[index] !== '"') {
        fail('Expected a quoted object key', { path });
      }
      const keyOffset = index;
      const key = parseString(path);
      if (seen.has(key)) {
        fail(`Duplicate object key "${key}"`, {
          code: 'duplicate_key',
          path,
          offset: keyOffset,
        });
      }
      seen.add(key);
      skipTrivia();
      if (source[index] !== ':') {
        fail(`Expected ":" after key "${key}"`, { path });
      }
      index += 1;
      const value = parseValue(`${path}.${key}`);
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      skipTrivia();
      if (source[index] === ',') {
        index += 1;
        skipTrivia();
        if (source[index] === '}') {
          index += 1;
          return result;
        }
        continue;
      }
      if (source[index] === '}') {
        index += 1;
        return result;
      }
      fail('Expected "," or "}" in object', { path });
    }
  }

  function parseValue(path) {
    skipTrivia();
    const ch = source[index];
    if (ch === undefined) {
      fail('Unexpected end of input', { path });
    }
    if (ch === '{') {
      depth += 1;
      if (depth > maxDepth) fail('Maximum nesting depth exceeded', { code: 'nesting_too_deep', path });
      const value = parseObject(path);
      depth -= 1;
      return value;
    }
    if (ch === '[') {
      depth += 1;
      if (depth > maxDepth) fail('Maximum nesting depth exceeded', { code: 'nesting_too_deep', path });
      const value = parseArray(path);
      depth -= 1;
      return value;
    }
    if (ch === '"') return parseString(path);
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber(path);
    if (source.startsWith('true', index)) {
      index += 4;
      return true;
    }
    if (source.startsWith('false', index)) {
      index += 5;
      return false;
    }
    if (source.startsWith('null', index)) {
      index += 4;
      return null;
    }
    fail(`Unexpected character "${ch}"`, { path });
  }

  skipTrivia();
  if (index >= source.length) {
    fail('Empty input: expected a JSON value', { code: 'empty_input', offset: 0 });
  }
  const value = parseValue('$');
  skipTrivia();
  if (index < source.length) {
    fail('Unexpected trailing content after JSON value', { code: 'trailing_content' });
  }
  return value;
}
