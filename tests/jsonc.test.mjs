import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigParseError, parseJsonc } from '../src/jsonc.mjs';

test('parseJsonc parses objects, arrays, comments, trailing commas and BOM', () => {
  const source = '\uFEFF{\n  // line comment\n  "name": "seech",\n  /* block\n     comment */\n  "list": [1, 2, 3,],\n  "nested": { "ok": true, "nothing": null, },\n}\n';
  const value = parseJsonc(source, { fileName: 'test.jsonc' });
  assert.deepEqual(value, {
    name: 'seech',
    list: [1, 2, 3],
    nested: { ok: true, nothing: null },
  });
});

test('parseJsonc handles escapes and numbers', () => {
  const value = parseJsonc('{"a":"line\\nquote\\\"slash\\\\unicode\\u0041","b":-1.5e2,"c":0}');
  assert.deepEqual(value, { a: 'line\nquote"slash\\unicodeA', b: -150, c: 0 });
});

test('parseJsonc rejects duplicate keys instead of keeping the last value', () => {
  assert.throws(
    () => parseJsonc('{"mcpServers":{"seech":{"url":"https://a.example/mcp"},"seech":{"url":"https://b.example/mcp"}}}', { fileName: 'dup.json' }),
    (error) => {
      assert.ok(error instanceof ConfigParseError);
      assert.equal(error.code, 'duplicate_key');
      assert.equal(error.line, 1);
      assert.match(error.message, /Duplicate object key "seech"/);
      return true;
    },
  );
});

test('parseJsonc rejects empty and malformed input with explicit error codes', () => {
  assert.throws(() => parseJsonc(''), (error) => error.code === 'empty_input');
  assert.throws(() => parseJsonc('   \n\t'), (error) => error.code === 'empty_input');
  assert.throws(() => parseJsonc('{"a":1} trailing'), (error) => error.code === 'trailing_content');
  assert.throws(() => parseJsonc('/* never closed'), (error) => error.code === 'unterminated_comment');
  assert.throws(() => parseJsonc('{"a":"unterminated}'), (error) => error.code === 'parse_error');
  assert.throws(() => parseJsonc('{"a": 01}'), (error) => error.code === 'parse_error');
  assert.throws(() => parseJsonc('{"a": }'), (error) => error.code === 'parse_error');
  assert.throws(() => parseJsonc('[1 2]'), (error) => error.code === 'parse_error');
  assert.throws(() => parseJsonc('['.repeat(300) + ']'.repeat(300)), (error) => error.code === 'nesting_too_deep');
  const deep = parseJsonc('['.repeat(200) + ']'.repeat(200));
  assert.equal(Array.isArray(deep), true);
});

test('parseJsonc reports line and column and protects the prototype', () => {
  assert.throws(
    () => parseJsonc('{\n  "ok": 1,\n  "bad":\n}', { fileName: 'lines.json' }),
    (error) => error.line === 4 && error.column === 1 && error.message.startsWith('lines.json:4:1:'),
  );
  const value = parseJsonc('{"__proto__":{"polluted":true},"constructor":1}');
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(value, '__proto__'), true);
  assert.equal(value.constructor, 1);
});

test('parseJsonc requires string input', () => {
  assert.throws(() => parseJsonc(null), TypeError);
  assert.throws(() => parseJsonc(Buffer.from('{}')), TypeError);
});
