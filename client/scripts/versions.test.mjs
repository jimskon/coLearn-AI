import assert from 'node:assert/strict';
import test from 'node:test';
import { behindNotice, courseName, versionSource } from '../src/utils/versions.js';

const now = Date.UTC(2026, 11, 28, 18);
const hoursAgo = (h) => now - h * 3600 * 1000;

test('after a save, only groups at work today and recent tests are mentioned', () => {
  assert.equal(behindNotice([], now), '');
  assert.equal(behindNotice([{ working: 4, finishedTests: 0, lastWorked: hoursAgo(24 * 90) }], now), '', 'last term\'s unfinished groups');
  assert.equal(behindNotice([{ working: 4, finishedTests: 2, lastWorked: null }], now), '');
  assert.equal(behindNotice([{ working: 1, finishedTests: 0, lastWorked: hoursAgo(1) }], now),
    '1 group at work stays on the version it started with.');
  assert.equal(behindNotice([
    { working: 2, finishedTests: 0, lastWorked: hoursAgo(1) }, { working: 1, finishedTests: 5, lastWorked: hoursAgo(72) },
  ], now), '2 groups at work stay on the version they started with. 5 finished tests will be regraded with the version they were taken on.');
});

test('classes and versions are named in plain words', () => {
  assert.equal(courseName({ name: 'Intro', section: '1', semester: 'fall', year: 2026 }), 'Intro · §1 · Fall 2026');
  assert.equal(courseName({ name: 'Intro' }), 'Intro');
  assert.equal(versionSource({ origin: 'restore', restoredFrom: 2 }), 'Restored from version 2');
  assert.equal(versionSource({ origin: 'editor' }), 'Saved in the editor');
});
