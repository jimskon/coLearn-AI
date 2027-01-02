'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { plannedSeconds, extraSeconds, stageOf, tickSeconds } = require('../coaching/clock');
const { chooseReply, strengthOf, isQuickSmallChange, changedShare } = require('../coaching/rules');

const { buildMessages } = require('../coaching/notes');

const idea = (status, main = true) => ({ idea: `an idea that is ${status}`, main, status });
const notes = (ideas, extra = {}) => ({
  questions: [{ qid: '1a', effort: 'real', ideas }],
  asked: null, reply: null, good: 'You ran it.', next: 'What does line 2 do?',
  followUp: 'What if the list were empty?', review: 'You ran it. The index starts at 0.', wellReasoned: false, ...extra,
});
const strong = (extra) => notes([idea('present')], extra);
const partial = (extra) => notes([idea('present'), idea('missing')], extra);
const reply = (n, options) => chooseReply({ notes: n, stage: 'early', trigger: 'check', usedShare: 0.8, ...options });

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
  assert.deepEqual(reply(strong()), { kind: 'none', text: null, advance: true, canContinue: true });
  const fast = reply(strong(), { usedShare: 0.1 });
  assert.deepEqual([fast.kind, fast.advance, fast.canContinue], ['follow_up', false, true]);
  assert.equal(reply(strong(), { usedShare: 0.1, followUpAsked: true }).advance, true);
  assert.equal(reply(strong(), { usedShare: 0.1, stage: 'up' }).advance, true);
});

test('praise is for well reasoned answers, and only when it is on', () => {
  assert.equal(reply(strong({ wellReasoned: true })).kind, 'praise');
  assert.equal(reply(strong({ wellReasoned: true }), { positive: false }).kind, 'none');
  assert.equal(reply(strong()).kind, 'none');
});

test('open work: a nudge, with Continue only once the planned time is up', () => {
  assert.deepEqual(reply(partial()), { kind: 'nudge', text: 'What does line 2 do?', advance: false, canContinue: false });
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
  assert.deepEqual(reply(partial(asked)), { kind: 'question', text: asked.reply, advance: false, canContinue: false });
  assert.equal(reply(strong(asked)).canContinue, true);
});

test('nobody leaves unfinished work without a review, whatever the praise setting', () => {
  for (const trigger of ['continue', 'time']) {
    for (const positive of [true, false]) {
      const left = reply(partial(), { trigger, positive, stage: 'up' });
      assert.deepEqual([left.kind, left.text, left.advance], ['review', 'You ran it. The index starts at 0.', true]);
    }
  }
  // The AI gave no review: one is made from its notes.
  assert.equal(reply(partial({ review: null }), { trigger: 'time' }).text, 'You ran it. an idea that is missing');
  assert.deepEqual(reply(strong(), { trigger: 'continue' }).kind, 'none');
});

test('without the AI nobody is stuck, and nothing says the answer was wrong', () => {
  assert.deepEqual(reply(null), { kind: 'unavailable', text: null, advance: false, canContinue: true });
  assert.equal(reply(null, { trigger: 'continue' }).advance, true);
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
