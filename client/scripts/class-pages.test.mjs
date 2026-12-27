import test from 'node:test';
import assert from 'node:assert/strict';
import { classPath, groupByTerm, kindOf, KIND_LABELS, lastClass, rememberClass, staffCard, studentCard, workTab, WORK_TABS } from '../src/utils/classPages.js';

const now = new Date('2026-12-01T12:00:00Z');
const act = (mode, more = {}) => ({
  activity_id: 7,
  authored_mode: mode,
  activity_type: mode === 'practice' ? 'assignment' : mode,
  student_status: 'not_started',
  instance_id: 50,
  ...more,
});

test('terms run from the newest back, in school-year order', () => {
  const terms = groupByTerm([
    { id: 1, semester: 'spring', year: 2026 }, { id: 2, semester: 'fall', year: 2026 },
    { id: 3, semester: 'summer', year: 2026 }, { id: 4, semester: 'spring', year: 2027 }, { id: 5, semester: 'fall', year: 2026 },
  ]);
  assert.deepEqual(terms.map((t) => t.label), ['Spring 2027', 'Fall 2026', 'Summer 2026', 'Spring 2026']);
  assert.deepEqual(terms[1].courses.map((c) => c.id), [2, 5]);
});

test('every kind of work is on exactly one tab', () => {
  const tabsOf = (a) => WORK_TABS.filter((t) => t.kinds.includes(kindOf(a))).map((t) => t.id);
  const expected = {
    group: 'activities', assignment: 'assignments', test: 'tests', practice: 'tests', demo: 'demos', playground: 'demos',
  };
  assert.deepEqual(Object.keys(expected).sort(), Object.keys(KIND_LABELS).sort());
  for (const [mode, tab] of Object.entries(expected)) assert.deepEqual(tabsOf(act(mode)), [tab], mode);
  assert.deepEqual(tabsOf({ activity_type: 'something new' }), ['activities']);
  assert.equal(workTab('people').id, 'activities');
  assert.equal(classPath(3, 'activities'), '/classes/3');
  assert.equal(classPath(3, 'demos'), '/classes/3/demos');
});

test('a student is offered the next step for each kind of activity', () => {
  const label = (a, o) => studentCard(a, { now, ...o }).action?.label;
  assert.equal(label(act('group')), 'Start');
  assert.equal(label(act('group', { student_status: 'in_progress' })), 'Continue');
  assert.equal(label(act('group', { student_status: 'complete' })), 'Review');
  assert.equal(label(act('playground', { instance_id: null })), 'Open');
  assert.equal(label(act('group', { instance_id: null }), { demoClass: true }), 'Join a group');
  const waiting = studentCard(act('assignment', { instance_id: null }), { now });
  assert.equal(waiting.action, null);
  assert.match(waiting.facts.join(), /not been added/);
});

test('the test student can start what students can, and only that', () => {
  const card = (a, o) => studentCard(act('group', { instance_id: null, ...a }), { now, ...o });
  assert.deepEqual(card({ can_try: true }).action, { label: 'Start', how: 'try' });
  assert.deepEqual(card({ can_try: true }, { demoClass: true }).action, { label: 'Join a group', how: 'try' });
  assert.deepEqual(card({ can_try: true, instance_id: 4, student_status: 'complete' }).action, { label: 'Review', how: 'try' });
  assert.equal(card({ can_try: false }).action, null);
});

test('group work shows the group, the role and the progress', () => {
  const run = { group_number: 4, members: 3, role: 'qc', completed_groups: 2, total_groups: 5 };
  const card = studentCard(act('group', { student_status: 'in_progress', run }), { now });
  assert.deepEqual(card.facts, ['Group 4', 'your role: Quality Control', '2 of 5 parts done']);
  assert.equal(card.progress, 0.4);
  assert.deepEqual(studentCard(act('group', { run: { ...run, members: 1 } }), { now }).facts, ['2 of 5 parts done']);
});

test('a score appears only when the server sent one', () => {
  const run = { submitted: true, reviewed: false, score: null, due_at: '2026-12-02 05:00:00' };
  const card = studentCard(act('assignment', { student_status: 'complete', run }), { now });
  assert.equal(card.done, true);
  assert.equal(card.outcome, 'Submitted, waiting for review');
  assert.deepEqual(card.tags, [], 'no due date once handed in');
  assert.equal(studentCard(act('test', { run: { ...run, reviewed: true, score: { earned: 9, possible: 10 } } }), { now }).outcome, 'Score 9/10');
  assert.equal(studentCard(act('practice', { run }), { now }).outcome, 'Completed');
});

test('times are shown while they matter', () => {
  assert.match(studentCard(act('assignment', { run: { due_at: '2026-12-02 05:00:00' } }), { now }).tags[0].text, /^Due /);
  assert.match(studentCard(act('test', { run: { opens_at: '2026-12-02 05:00:00', minutes: 30 } }), { now }).tags[0].text, /^Opens /);
  const opened = studentCard(act('test', { run: { opens_at: '2026-12-01 11:00:00', minutes: 30 } }), { now });
  assert.deepEqual(opened.tags, []);
  assert.equal(opened.action.label, 'Start');
});

test('the instructor is taken to the page that does the job', () => {
  const counts = { runs: 6, finished: 2, working: 3, submitted: 0, to_review: 0 };
  const main = (a) => staffCard(a, 3, { now }).main;
  assert.deepEqual(main(act('group', { counts })), { label: 'Run live', to: '/view-groups/3/7' });
  assert.deepEqual(main(act('group')), { label: 'Set up', to: '/view-groups/3/7' });
  assert.deepEqual(main(act('test')), { label: 'Set up', to: '/test-setup/3/7' });
  assert.deepEqual(main(act('test', { counts })), { label: 'View tests', to: '/view-tests/3/7' });
  assert.deepEqual(main(act('test', { counts: { ...counts, to_review: 4 } })), { label: 'Review 4', to: '/view-tests/3/7' });
  assert.deepEqual(main(act('assignment', { counts })), { label: 'View work', to: '/view-groups/3/7' });
  assert.deepEqual(main(act('practice')), { label: 'Set up', to: '/view-groups/3/7' });
  assert.deepEqual(main(act('demo')), { label: 'Open', how: 'demo' });
  assert.deepEqual(staffCard(act('group', { counts }), 3, { now }).facts, ['6 groups', '3 working', '2 finished']);
});

test('the last class is kept per person', () => {
  const kept = {};
  const storage = { setItem: (k, v) => { kept[k] = v; }, getItem: (k) => kept[k] ?? null };
  rememberClass(1, { id: 9, name: 'COMP 118', code: 'secret' }, storage);
  assert.deepEqual(lastClass(1, storage), { id: 9, name: 'COMP 118' });
  assert.equal(lastClass(2, storage), null);
  assert.equal(lastClass(1, { getItem() { throw new Error('blocked'); } }), null);
});
