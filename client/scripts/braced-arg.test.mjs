import assert from 'node:assert/strict';
import test from 'node:test';
import { readBracedArg } from '../src/utils/bracedArg.js';

test('reads a plain argument', () => {
  assert.equal(
    readBracedArg('\\feedbackprompt{Check they name the output.}', 'feedbackprompt'),
    'Check they name the output.',
  );
});

test('keeps code with nested braces whole', () => {
  const line = '\\sampleresponses{void f() {\\\\    x = 1;\\\\}\\\\Output: 1}';
  assert.equal(
    readBracedArg(line, 'sampleresponses'),
    'void f() {\\\\    x = 1;\\\\}\\\\Output: 1',
  );
});

test('stops at the matching brace when text follows', () => {
  assert.equal(readBracedArg('\\followupprompt{Ask {why}} trailing', 'followupprompt'), 'Ask {why}');
});

test('falls back to the last brace when the braces do not balance', () => {
  assert.equal(readBracedArg('\\sampleresponses{if (x) { y }', 'sampleresponses'), 'if (x) { y ');
});

test('returns an empty string for empty braces and null when the command is missing', () => {
  assert.equal(readBracedArg('\\sampleresponses{}', 'sampleresponses'), '');
  assert.equal(readBracedArg('\\question{Hi}', 'sampleresponses'), null);
});
