import test from 'node:test';
import assert from 'node:assert/strict';
import { coachingMarks, groupMessage, sectionPlan, shouldMoveOn, whereTheyStand } from '../src/utils/coaching.js';

const q = (n) => ({ type: 'question', id: n });
const section = { key: 'section-1', minutes: 10 };

test('a section is shared by its question groups that have questions', () => {
  const groups = [
    { section, content: [q(1)] },
    { section, content: [{ type: 'text' }] },
    { section, content: [q(2)] },
    { section: { key: 'section-2', minutes: null }, content: [q(3)] },
    { section: null, content: [q(4)] },
  ];
  assert.deepEqual(sectionPlan(groups, 0), { sectionKey: 'section-1', sectionMinutes: 10, groupsInSection: 2, indexInSection: 0 });
  assert.equal(sectionPlan(groups, 2).indexInSection, 1);
  assert.equal(sectionPlan(groups, 3).sectionMinutes, null);
  assert.deepEqual(sectionPlan(groups, 4), { sectionKey: null, sectionMinutes: null, groupsInSection: 1, indexInSection: 0 });
});

test('the page takes the group on only when the extra time is used and typing has paused', () => {
  const now = 1_000_000;
  const state = { stage: 'over', finished: false, busy: false, now, lastInputAt: now - 11000 };
  assert.equal(shouldMoveOn(state), true);
  assert.equal(shouldMoveOn({ ...state, stage: 'up' }), false);
  assert.equal(shouldMoveOn({ ...state, stage: undefined }), false);
  assert.equal(shouldMoveOn({ ...state, finished: true }), false);
  assert.equal(shouldMoveOn({ ...state, busy: true }), false);
  assert.equal(shouldMoveOn({ ...state, lastInputAt: now - 3000 }), false);
  // Asked to fill in a blank answer: a minute to do so.
  assert.equal(shouldMoveOn({ ...state, blankAskedAt: now - 30000 }), false);
  assert.equal(shouldMoveOn({ ...state, blankAskedAt: now - 61000 }), true);
  // After a failed try it waits before the next.
  assert.equal(shouldMoveOn({ ...state, lastTryAt: now - 5000 }), false);
});

const questions = [
  { qid: '1a', kind: 'text', coached: true },
  { qid: '1b', kind: 'code', coached: true },
  { qid: '1c', kind: 'text', coached: false },
];

test('while the group stays, no question is final, and each remark is kept with its question', () => {
  const { answers, unanswered } = coachingMarks(questions, {
    advance: false, open: { '1a': false, '1b': true }, remarks: { '1a': { text: null }, '1b': { text: 'Look at line 2.' } },
  });
  assert.deepEqual([answers['1aS'], answers['1bS'], answers['1cS']], ['inprogress', 'inprogress', 'complete']);
  assert.deepEqual([answers['1aFM'], answers['1bCodeAccepted'], answers['1cFM']], ['accepted', 'false', 'accepted']);
  assert.deepEqual([answers['1aF1'], answers['1bF1'], answers['1bAF']], ['', 'Look at line 2.', 'group']);
  assert.deepEqual(unanswered, ['1b (needs revision)']);
});

test('leaving with open work keeps it marked as open for the teacher', () => {
  const { answers, unanswered } = coachingMarks(questions, {
    advance: true, open: { '1a': true, '1b': false }, remarks: { '1a': { text: 'You ran it.' } },
  });
  assert.deepEqual([answers['1aS'], answers['1bS']], ['inprogress', 'complete']);
  assert.equal(answers['1aFM'], 'needsRevision');
  assert.deepEqual(unanswered, ['1a (AI)']);
});

test('answers the AI could not review are neither right nor wrong', () => {
  const { answers, unanswered } = coachingMarks(questions, { advance: true, open: {}, remarks: { '1a': { text: 'From the last check.' } } });
  assert.equal(answers['1aFM'], '');
  assert.equal(answers['1aF1'], '');
  assert.equal(answers['1aS'], 'inprogress');
  assert.deepEqual(unanswered, ['1a (evaluation error)', '1b (evaluation error)']);
});

test('one line says what is left', () => {
  const left = (...open) => whereTheyStand(Object.fromEntries(open.map((isOpen, i) => [`1${'abcd'[i]}`, { open: isOpen }])));
  assert.equal(left(false, true, true), '1a is done. Take another look at 1b and 1c.');
  assert.equal(left(false, false, false, true), '1a, 1b and 1c are done. Take another look at 1d.');
  assert.equal(left(true), 'Take another look at 1a.');
  assert.equal(left(false, false), '');
  assert.equal(whereTheyStand(undefined), '');
});

test('the line below a question group', () => {
  const questions = { '1a': { open: true, text: 'Look at line 2.' } };
  const reply = { kind: 'nudge', text: 'Look at line 2.' };
  assert.equal(groupMessage({ reply, questions }, { working: true }), 'Take another look at 1a.');
  assert.equal(groupMessage({ reply, questions }, { working: false }), '');
  assert.match(groupMessage({ reply: { kind: 'unavailable', text: null }, questions }, { working: false }), /saved/);
  // Coached before remarks were kept per question.
  assert.equal(groupMessage({ reply, questions: {} }, { working: false }), 'Look at line 2.');
  assert.equal(groupMessage({ reply: null }, { working: true }), '');
});
