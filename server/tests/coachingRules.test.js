'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { plannedSeconds, extraSeconds, stageOf, tickSeconds } = require('../coaching/clock');
const { chooseReply, strengthOf, isQuickSmallChange, changedShare } = require('../coaching/rules');

const { buildMessages, readNotes } = require('../coaching/notes');

const idea = (status, main = true) => ({ idea: `an idea that is ${status}`, main, status });
const question = (qid, ideas, extra = {}) => ({
  qid, effort: 'real', ideas, wellReasoned: false, asked: null, reply: null,
  good: 'You ran it.', next: `What does line 2 do in ${qid}?`, review: 'You ran it. The index starts at 0.', ...extra,
});
const together = (...questions) => ({ questions, followUp: 'What if the list were empty?', followUpQid: questions[0].qid });
const notes = (ideas, extra) => together(question('1a', ideas, extra));
const strong = (extra) => notes([idea('present')], extra);
const partial = (extra) => notes([idea('present'), idea('missing')], extra);
const reply = (n, options) => chooseReply({ notes: n, stage: 'early', trigger: 'check', usedShare: 0.8, ...options });
const summary = ({ kind, text, advance, canContinue }) => ({ kind, text, advance, canContinue });

test('a question group gets an equal share of what is left of its section', () => {
  assert.equal(plannedSeconds({ sectionMinutes: 10, groupsInSection: 2, indexInSection: 0 }), 300);
  // The first took 7 minutes, so 3 are left for the second.
  assert.equal(plannedSeconds({ sectionMinutes: 10, groupsInSection: 2, indexInSection: 1, usedEarlierSeconds: 420 }), 180);
  assert.equal(plannedSeconds({ sectionMinutes: 10, groupsInSection: 2, indexInSection: 1, usedEarlierSeconds: 900 }), 60);
  assert.equal(plannedSeconds({}), 300);
});

test('stages: planned time, then 10% more but at least a minute', () => {
  assert.equal(extraSeconds(1200), 120);
  assert.equal(extraSeconds(300), 60);
  assert.equal(stageOf(0, 300), 'early');
  assert.equal(stageOf(299, 300), 'early');
  assert.equal(stageOf(300, 300), 'up');
  assert.equal(stageOf(359, 300), 'up');
  assert.equal(stageOf(360, 300), 'over');
});

test('the clock stops while paused, when nobody does anything, and when pages are closed', () => {
  assert.equal(tickSeconds({ sinceTick: null }), 0);
  assert.equal(tickSeconds({ sinceTick: 10, sinceActivity: 20 }), 10);
  assert.equal(tickSeconds({ sinceTick: 10, sinceActivity: 20, paused: true }), 0);
  assert.equal(tickSeconds({ sinceTick: 10, sinceActivity: 301 }), 0);
  assert.equal(tickSeconds({ sinceTick: 10, sinceActivity: 301, active: true }), 10);
  assert.equal(tickSeconds({ sinceTick: 3600, sinceActivity: 3600, active: true }), 60);
});

test('strength looks at main ideas, at any wrong idea, and at effort', () => {
  assert.equal(strengthOf(strong().questions), 'strong');
  assert.equal(strengthOf(notes([idea('present'), idea('missing', false)]).questions), 'strong');
  assert.equal(strengthOf(notes([idea('present'), idea('wrong', false)]).questions), 'partial');
  assert.equal(strengthOf(partial().questions), 'partial');
  assert.equal(strengthOf([{ qid: '1a', effort: 'little', ideas: [idea('missing')] }]), 'little');
  // A short answer that has the idea is not "little".
  assert.equal(strengthOf([{ qid: '1a', effort: 'little', ideas: [idea('present')] }]), 'strong');
});

test('a strong answer goes on; a fast one first gets a single question to discuss', () => {
  assert.deepEqual(summary(reply(strong())), { kind: 'none', text: null, advance: true, canContinue: true });
  const fast = reply(strong(), { usedShare: 0.1 });
  assert.deepEqual([fast.kind, fast.advance, fast.canContinue], ['follow_up', false, true]);
  assert.equal(reply(strong(), { usedShare: 0.1, followUpAsked: true }).advance, true);
  assert.equal(reply(strong(), { usedShare: 0.1, stage: 'up' }).advance, true);
});

test('praise is for well reasoned answers, and only when it is on', () => {
  assert.equal(reply(strong({ wellReasoned: true })).kind, 'praise');
  assert.equal(reply(strong({ wellReasoned: true }), { positive: () => false }).kind, 'none');
  assert.equal(reply(strong()).kind, 'none');
});

test('open work: a nudge, with Continue only once the planned time is up', () => {
  assert.deepEqual(summary(reply(partial())), { kind: 'nudge', text: 'What does line 2 do in 1a?', advance: false, canContinue: false });
  assert.equal(reply(partial(), { stage: 'up' }).canContinue, true);
  const little = { ...partial(), questions: [{ qid: '1a', effort: 'none', ideas: [idea('missing')] }] };
  assert.equal(reply(little).kind, 'talk');
});

test('quick small changes get no new hint, unless they moved the answer forward', () => {
  assert.equal(reply(partial(), { quickSmallChange: true }).kind, 'step_back');
  assert.equal(reply(partial(), { quickSmallChange: true, progressed: true }).kind, 'nudge');
  assert.equal(reply(strong(), { quickSmallChange: true }).advance, true);
});

test('a question from the group is answered', () => {
  const asked = { asked: 'What is an index?', reply: 'It is a position number.' };
  assert.deepEqual(summary(reply(partial(asked))), { kind: 'question', text: asked.reply, advance: false, canContinue: false });
  assert.equal(reply(strong(asked)).canContinue, true);
});

test('nobody leaves unfinished work without a review, whatever the praise setting', () => {
  for (const trigger of ['continue', 'time']) {
    for (const positive of [true, false]) {
      const left = reply(partial(), { trigger, positive: () => positive, stage: 'up' });
      assert.deepEqual([left.kind, left.text, left.advance], ['review', 'You ran it. The index starts at 0.', true]);
    }
  }
  // The AI gave no review: one is made from its notes.
  assert.equal(reply(partial({ review: null }), { trigger: 'time' }).text, 'You ran it. an idea that is missing');
  assert.deepEqual(reply(strong(), { trigger: 'continue' }).kind, 'none');
});

test('without the AI nobody is stuck, and nothing says the answer was wrong', () => {
  assert.deepEqual(reply(null), { kind: 'unavailable', text: null, advance: false, canContinue: true, questions: null });
  assert.equal(reply(null, { trigger: 'continue' }).advance, true);
});

const done = [idea('present')];
const open = [idea('missing')];

test('each question has its own remark; only those with open work are marked', () => {
  const { questions, text } = reply(together(question('1a', done), question('1b', open), question('1c', open)));
  assert.deepEqual(Object.values(questions).map((q) => [q.kind, q.open, q.text]), [
    ['done', false, null], ['work', true, 'What does line 2 do in 1b?'], ['work', true, 'What does line 2 do in 1c?'],
  ]);
  assert.equal(text, '1b: What does line 2 do in 1b?\n1c: What does line 2 do in 1c?');
});

test('earlier remarks are kept, and finished work gets a word about what was good', () => {
  const first = reply(together(question('1a', open), question('1b', open)));
  const second = reply(together(question('1a', done), question('1b', open, { next: 'New hint' })), {
    told: first.questions, unchanged: ['1b'],
  });
  // 1a was fixed; 1b was left alone, so its remark stands.
  assert.deepEqual(second.questions['1a'],
    { kind: 'done', text: 'You ran it.', open: false, isNew: true, earlier: ['What does line 2 do in 1a?'] });
  assert.deepEqual(second.questions['1b'],
    { kind: 'work', text: 'What does line 2 do in 1b?', open: true, isNew: false, earlier: [] });

  const third = reply(together(question('1a', done, { good: 'Other words.' }), question('1b', open, { next: 'New hint' })), { told: second.questions });
  assert.deepEqual([third.questions['1a'].text, third.questions['1a'].isNew], ['You ran it.', false]);
  assert.deepEqual([third.questions['1b'].text, third.questions['1b'].earlier], ['New hint', ['What does line 2 do in 1b?']]);
});

test('on leaving, every open question gets its own review, whatever was said before', () => {
  const told = reply(together(question('1a', done), question('1b', open))).questions;
  const left = reply(together(question('1a', done), question('1b', open)), { trigger: 'time', told, unchanged: ['1a', '1b'] });
  assert.deepEqual(Object.values(left.questions).map((q) => q.kind), ['done', 'review']);
  assert.deepEqual(left.questions['1b'].earlier, ['What does line 2 do in 1b?']);
});

test('a question to talk about, and an answer, belong to one question', () => {
  const two = (extra) => together(question('1a', done, extra), question('1b', done));
  const fast = reply({ ...two(), followUpQid: '1b' }, { usedShare: 0.1 });
  assert.deepEqual(Object.values(fast.questions).map((q) => q.kind), ['done', 'follow_up']);
  const after = reply(two(), { trigger: 'continue', told: fast.questions });
  assert.deepEqual([after.advance, after.questions['1a'].text, after.questions['1b'].text], [true, null, 'You ran it.']);
  // The AI named no question, or one that is not there: the last one.
  assert.equal(reply({ ...two(), followUpQid: '9z' }, { usedShare: 0.1 }).questions['1b'].kind, 'follow_up');
  const asked = reply(two({ asked: 'Why 0?', reply: 'It counts the steps from the start.' }));
  assert.deepEqual([asked.kind, asked.advance, asked.questions['1a'].kind, asked.questions['1b'].kind], ['question', false, 'question', 'done']);
});

test('what counts as a quick small change', () => {
  const before = 'apple banana bootlicker, and the index starts at one';
  assert.equal(isQuickSmallChange({ before, after: before.replace('one', 'two'), secondsSince: 10 }), true);
  assert.equal(isQuickSmallChange({ before, after: before.replace('one', 'two'), secondsSince: 90 }), false);
  assert.equal(isQuickSmallChange({ before, after: `${before} because Python counts from zero`, secondsSince: 10 }), false);
  assert.equal(isQuickSmallChange({ before: null, after: before, secondsSince: null }), false);
  assert.equal(changedShare('Same  text', 'same text'), 0);
});

test('code beside a text answer is shown as the group\'s own only when they changed it', () => {
  const ask = (codeChanged) => buildMessages({
    questions: [{ qid: '1a', kind: 'text', questionText: 'Write it, then explain.', answer: 'an error', codeContext: 'x[4] = 1', codeChanged }],
    language: 'English', purpose: 'early',
  })[1].content;
  assert.match(ask(true), /Code the group wrote or changed[^\n]*\nx\[4\] = 1/);
  assert.doesNotMatch(ask(true), /Code in the question/);
  assert.match(ask(false), /Code in the question:\nx\[4\] = 1/);
});

test('the AI sees what was said about a question beside that question', () => {
  const ask = (qid) => ({ qid, kind: 'text', questionText: `Question text ${qid}`, answer: 'x' });
  const [, { content }] = buildMessages({
    questions: [ask('1a'), ask('1b')], told: { '1b': { text: 'Look at line 2.' } }, language: 'English', purpose: 'up',
  });
  assert.ok(content.indexOf('Look at line 2.') > content.indexOf('Question text 1b'));
  assert.equal(content.match(/was told about this question/g).length, 1);
});

test('notes are usable only when they cover every question', () => {
  const noted = {
    effort: 'real', ideas: [{ idea: 'x', main: true, status: 'missing' }],
    well_reasoned: false, asked: '', reply: '', good: 'Good.', next: 'null', review: '',
  };
  const questions = ['1a', '1b'].map((qid) => ({ qid, kind: 'text', answer: 'a list of names' }));
  assert.equal(readNotes({ q1: noted }, questions), null);
  const read = readNotes({ q1: noted, q2: noted, follow_up: 'Why?', follow_up_question: 'q2' }, questions);
  assert.deepEqual([read.questions[1].qid, read.questions[1].good, read.questions[1].next], ['1b', 'Good.', null]);
  assert.deepEqual([read.followUp, read.followUpQid], ['Why?', '1b']);
});
