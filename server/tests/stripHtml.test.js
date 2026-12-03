'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { stripHtml } = require('../../shared/stripHtml.cjs');

test('removes real HTML tags and turns <br> into a newline', () => {
  assert.equal(stripHtml('<p>Hello <strong>there</strong><br/>friend</p>'), 'Hello there\nfriend');
  assert.equal(stripHtml('<span class="x">a</span><!-- note -->b'), 'ab');
  assert.equal(stripHtml('<script>alert(1)</script>ok'), 'ok');
});

test('keeps angle brackets used in code and math', () => {
  const samples = [
    'auto makes person a pair<string, int>, from the vector',
    'vector<pair<string, int>> people;',
    'vector<int> v; map<string, double> m;',
    '#include <iostream>\n#include <string>',
    'if (a < b && c > d)',
    'pair<s, t> and template <typename T>',
  ];
  for (const s of samples) assert.equal(stripHtml(s), s);
});

test('handles empty and missing input', () => {
  assert.equal(stripHtml(''), '');
  assert.equal(stripHtml(undefined), '');
  assert.equal(stripHtml(null), '');
});
