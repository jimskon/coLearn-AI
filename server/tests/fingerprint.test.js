const test = require('node:test');
const assert = require('node:assert/strict');

const { FORMAT, stableStringify, hash, compareFingerprints } = require('../utils/fingerprint');

test('stableStringify ignores key order and writes Maps, Sets and Dates in a fixed form', () => {
  const a = { b: 1, a: [new Date('2026-01-02T03:04:05Z'), new Set(['y', 'x'])], m: new Map([['k2', 2], ['k1', 1]]) };
  const b = { m: new Map([['k1', 1], ['k2', 2]]), a: [new Date('2026-01-02T03:04:05Z'), new Set(['x', 'y'])], b: 1 };
  assert.equal(stableStringify(a), stableStringify(b));
  assert.equal(hash(a), hash(b));
  assert.notEqual(hash(a), hash({ ...b, b: 2 }));
  assert.equal(stableStringify({ x: undefined, y: () => 1, z: NaN }), '{"z":"NaN"}');
});

function fingerprint(overrides = {}) {
  return {
    format: FORMAT,
    columns: { instances: ['activity_id'], activities: ['name'] },
    tables: { responses: 10, activity_instances: 2 },
    instances: {
      1: { row: 'r1', responses: { n: 4, h: 'a' }, drafts: { n: 0, h: null }, members: { n: 3, h: 'm' } },
      2: { row: 'r2', responses: { n: 6, h: 'b' }, drafts: { n: 1, h: 'd' }, members: { n: 2, h: 'n' } },
    },
    activities: { 7: 'act7' },
    research: { runs: { 1: { activityId: '7', status: 'completed', h: 'rec1' } }, unavailableActivities: [] },
    ...overrides,
  };
}

test('identical fingerprints pass', () => {
  assert.deepEqual(compareFingerprints(fingerprint(), fingerprint()), { failures: [], notes: [] });
});

test('a changed or lost answer, run or activity text fails', () => {
  const after = fingerprint();
  after.instances[1] = { ...after.instances[1], responses: { n: 4, h: 'CHANGED' } };
  after.instances[2] = { ...after.instances[2], responses: { n: 5, h: 'b' } };
  after.activities[7] = 'edited';
  const { failures } = compareFingerprints(fingerprint(), after);
  assert.deepEqual(failures, [
    'run 1: responses changed',
    'run 2: responses 6 → 5',
    'activity 7: text or source changed',
  ]);

  const gone = fingerprint();
  delete gone.instances[2];
  assert.deepEqual(compareFingerprints(fingerprint(), gone).failures, ['run 2: gone']);
});

test('a changed research reconstruction fails, unless the activity text was unreadable', () => {
  const after = fingerprint();
  after.research = { runs: { 1: { activityId: '7', status: 'not_finished', h: 'other' } }, unavailableActivities: [] };
  assert.deepEqual(compareFingerprints(fingerprint(), after).failures, ['research run 1: status completed → not_finished']);

  after.research.unavailableActivities = ['7'];
  const { failures, notes } = compareFingerprints(fingerprint(), after);
  assert.deepEqual(failures, []);
  assert.ok(notes.some((n) => /could not be read/.test(n)));
});

test('new tables, rows and runs are notes, a shrinking table is a failure', () => {
  const after = fingerprint({ tables: { responses: 12, activity_instances: 2, schema_migrations: 28 } });
  after.instances[3] = { row: 'r3', responses: { n: 0, h: null }, drafts: { n: 0, h: null }, members: { n: 0, h: null } };
  const { failures, notes } = compareFingerprints(fingerprint(), after);
  assert.deepEqual(failures, []);
  assert.ok(notes.includes('table responses: 10 rows before, 12 after'));
  assert.ok(notes.includes('table schema_migrations: new (28 rows)'));
  assert.ok(notes.some((n) => n.startsWith('1 new run(s): 3')));

  const shrunk = fingerprint({ tables: { responses: 9, activity_instances: 2 } });
  assert.deepEqual(compareFingerprints(fingerprint(), shrunk).failures, ['table responses: 10 rows before, 9 after']);
});

test('a fingerprint in another format is refused', () => {
  const { failures } = compareFingerprints(fingerprint(), fingerprint({ format: 'something/v9' }));
  assert.equal(failures.length, 1);
  assert.match(failures[0], /Unknown fingerprint format/);
});
