'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { outdatedPage, MESSAGE } = require('../ai/outdatedPage');

function send(url, user = { id: 1 }) {
  let answer = 'next';
  outdatedPage({ method: 'POST', path: url, user }, { json: (body) => { answer = body; } }, () => {});
  return answer;
}

test('an old page is told to reload and does not go on', () => {
  for (const url of ['/evaluate-response', '/evaluate-code', '/evaluate-python-code', '/evaluate-cpp-code']) {
    assert.deepEqual(send(url), { accepted: false, decision: 'revise', canContinue: false, feedback: MESSAGE });
  }
});

test('other AI routes, and callers who are not signed in, are left to the router', () => {
  assert.equal(send('/activity-assist'), 'next');
  assert.equal(send('/evaluate-response', null), 'next');
});

test('the current page does not use the old checks', () => {
  const src = path.join(__dirname, '../../client/src');
  const files = fs.readdirSync(src, { recursive: true }).filter((file) => /\.jsx?$/.test(file));
  assert.ok(files.length > 50);
  assert.deepEqual(files.filter((file) => /api\/ai\/evaluate-/.test(fs.readFileSync(path.join(src, file), 'utf8'))), []);
});
