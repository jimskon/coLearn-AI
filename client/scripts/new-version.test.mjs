import test from 'node:test';
import assert from 'node:assert/strict';
import { versionStep } from '../src/utils/newVersion.js';

const old = { page: '2.7.2', server: '2.7.3', opened: false, tried: false };

test('an old page reloads when it is opened, and only asks while it is in use', () => {
  assert.equal(versionStep({ ...old, opened: true }), 'reload');
  assert.equal(versionStep(old), 'offer');
});

test('nothing happens at the same version, without an answer, or after a reload that did not help', () => {
  assert.equal(versionStep({ ...old, server: '2.7.2', opened: true }), 'none');
  assert.equal(versionStep({ ...old, server: undefined, opened: true }), 'none');
  assert.equal(versionStep({ ...old, opened: true, tried: true }), 'none');
  assert.equal(versionStep({ ...old, tried: true }), 'none');
});
