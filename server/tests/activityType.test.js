const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeActivityType,
  inferActivityTypeFromLines,
  inferAuthoredModeFromLines,
  inferTypesForList,
  openToStudents,
} = require('../utils/activityType');

test('normalizeActivityType maps supported authored modes to canonical types', () => {
  assert.equal(normalizeActivityType('group'), 'group');
  assert.equal(normalizeActivityType('normal'), 'group');
  assert.equal(normalizeActivityType('test'), 'test');
  assert.equal(normalizeActivityType('demo'), 'demo');
  assert.equal(normalizeActivityType('playground'), 'playground');
  assert.equal(normalizeActivityType('assignment'), 'assignment');
  assert.equal(normalizeActivityType('weird-mode'), null);
});

test('inferActivityTypeFromLines defaults to group when no markers are present', () => {
  assert.equal(
    inferActivityTypeFromLines(['\\title{Hello}', '\\questiongroup{One}']),
    'group'
  );
});

test('inferActivityTypeFromLines supports legacy and modern test syntax', () => {
  assert.equal(
    inferActivityTypeFromLines(['\\test', '\\questiongroup{One}']),
    'test'
  );
  assert.equal(
    inferActivityTypeFromLines(['\\mode{test}', '\\questiongroup{One}']),
    'test'
  );
});

test('inferActivityTypeFromLines supports explicit group, demo, and playground modes', () => {
  assert.equal(
    inferActivityTypeFromLines(['\\mode{group}', '\\questiongroup{One}']),
    'group'
  );
  assert.equal(
    inferActivityTypeFromLines(['\\mode{demo}', '\\questiongroup{One}']),
    'demo'
  );
  assert.equal(
    inferActivityTypeFromLines(['\\mode{playground}', '\\questiongroup{One}']),
    'playground'
  );
  assert.equal(
    inferActivityTypeFromLines(['\\mode{assignment}', '\\questiongroup{One}']),
    'assignment'
  );
});

test('inferAuthoredModeFromLines preserves demo and playground as authored modes', () => {
  assert.equal(
    inferAuthoredModeFromLines(['\\mode{playground}', '\\questiongroup{One}']),
    'playground'
  );
  assert.equal(
    inferAuthoredModeFromLines(['\\mode{demo}', '\\questiongroup{One}']),
    'demo'
  );
  assert.equal(
    inferAuthoredModeFromLines(['\\mode{assignment}', '\\questiongroup{One}']),
    'assignment'
  );
});

test('inferActivityTypeFromLines prefers explicit mode over legacy fallback markers', () => {
  assert.equal(
    inferActivityTypeFromLines(['\\test', '\\mode{group}', '\\questiongroup{One}']),
    'group'
  );
});

test('a class list reads each Google Doc once for everyone, and again after a while', async () => {
  let reads = 0;
  let clock = 1000;
  let mode = 'practice';
  const load = async () => { reads += 1; return [`\\mode{${mode}}`]; };
  const doc = { sheet_url: 'https://docs.example.test/one', source_type: 'remote' };
  const list = () => inferTypesForList(doc, { load, now: () => clock });

  const answers = await Promise.all(Array.from({ length: 30 }, list));
  assert.equal(reads, 1);
  assert.deepEqual(answers[29], { activityType: 'assignment', authoredMode: 'practice' });

  mode = 'group';
  clock += 6 * 60 * 1000;
  assert.equal((await list()).authoredMode, 'group');
  assert.equal(reads, 2);
});

test('a class list keeps the last known type while Google refuses, and does not keep asking', async () => {
  let reads = 0;
  let clock = 1000;
  let refuse = false;
  const load = async () => { reads += 1; if (refuse) throw new Error('quota'); return ['\\mode{playground}']; };
  const doc = { sheet_url: 'https://docs.example.test/two' };
  const list = (d = doc) => inferTypesForList(d, { load, now: () => clock });

  await list();
  refuse = true;
  clock += 6 * 60 * 1000;
  assert.equal((await list()).activityType, 'playground');
  await list();
  assert.equal(reads, 2);
  assert.equal((await list({ sheet_url: 'https://docs.example.test/new', is_test: 1 })).activityType, 'test');

  refuse = false;
  clock += 61 * 1000;
  await list();
  assert.equal(reads, 4);
});

test('a class list always uses the stored text of a local activity', async () => {
  const doc = (mode) => ({ source_type: 'local', sheet_url: 'https://docs.example.test/one', content_text: `\\mode{${mode}}` });
  assert.equal((await inferTypesForList(doc('test'))).activityType, 'test');
  assert.equal((await inferTypesForList(doc('demo'))).activityType, 'demo');
});

test('students see an activity once it is set up', () => {
  const open = (activityType, more) => !!openToStudents({ activityType, setUp: false, hidden: false, demoClass: false, ...more });
  for (const type of ['group', 'assignment', 'test']) {
    assert.equal(open(type), false, type);
    assert.equal(open(type, { setUp: true }), true, type);
    assert.equal(open(type, { setUp: true, hidden: true }), false, type);
    assert.equal(open(type, { demoClass: true }), type !== 'test', type);
  }
  for (const type of ['demo', 'playground']) {
    assert.equal(open(type), true, type);
    assert.equal(open(type, { hidden: true }), false, type);
  }
});
