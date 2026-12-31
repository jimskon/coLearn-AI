'use strict';
// Research studies select runs by activity type (the authored \mode).
const assert = require('node:assert/strict');
const test = require('node:test');

const { inferAuthoredModeFromLines } = require('../utils/activityType');
const { extractActivityResearchMeta } = require('../../shared/activityResearchMeta.cjs');
const { researchActivityType } = require('../research/trace');
const { selectActivityTypes, parseActivityTypes, parseOptions } = require('../research/service');

const trace = () => ({
  instances: [{ id: 1, activityId: 10 }, { id: 2, activityId: 20 }, { id: 3, activityId: 30 }, { id: 4, activityId: 10 }],
  activities: new Map([
    [10, { id: 10, activityType: 'group' }],
    [20, { id: 20, activityType: 'assignment' }],
    [30, { id: 30, activityType: 'demo' }],
  ]),
  excluded: { tests: 0 },
});

test('activity type comes from \\mode, defaulting to group', () => {
  assert.equal(inferAuthoredModeFromLines(['\\title{X}']), 'group');
  assert.equal(inferAuthoredModeFromLines(['\\mode{assignment}']), 'assignment');
  assert.equal(inferAuthoredModeFromLines(['\\mode{practice}']), 'practice');
  assert.equal(inferAuthoredModeFromLines(['\\mode{demo}']), 'demo');
});

test('only group activities are included by default; the rest are counted', () => {
  const out = selectActivityTypes(trace(), parseOptions({}).activityTypes);
  assert.deepEqual(out.instances.map((i) => i.id), [1, 4]);
  assert.equal(out.excluded.activityTypeNotSelected, 2);
  assert.deepEqual(out.runsByActivityType, { group: 2, assignment: 1, demo: 1 });
});

test('checked types are included', () => {
  const out = selectActivityTypes(trace(), parseActivityTypes(['group', 'demo']));
  assert.deepEqual(out.instances.map((i) => i.id), [1, 3, 4]);
  assert.equal(out.excluded.activityTypeNotSelected, 1);
});

const typeOf = (text) => {
  const lines = text.split('\n');
  return researchActivityType(lines, extractActivityResearchMeta(lines).questions);
};
const opinion = '\\questiongroup{A}\n\\question{Which do you prefer?}\n\\multiplechoice{}\n\\choice{This}\n\\choice{That}\n\\endquestion';
const real = '\\question{Why?}\n\\textresponse{3}\n\\endquestion';

test('a survey activity is not a group activity', () => {
  assert.equal(typeOf(`\\mode{survey}\n${opinion}\n\\endquestiongroup`), 'survey');
  assert.equal(typeOf(`\\mode{ Survey }\n${opinion}\n${real}\n\\endquestiongroup`), 'survey');
  assert.equal(typeOf(`${opinion}\n\\endquestiongroup`), 'survey');
  // Reflection questions at the end of a group activity do not make it a survey.
  assert.equal(typeOf(`${opinion}\n${real}\n\\endquestiongroup`), 'group');
  assert.equal(typeOf('\\title{Empty}'), 'group');
  assert.equal(typeOf(`\\mode{assignment}\n${opinion}\n\\endquestiongroup`), 'assignment');
});

test('surveys are left out whatever is selected, and counted on their own', () => {
  const t = trace();
  t.activities.get(30).activityType = 'survey';
  const out = selectActivityTypes(t, parseActivityTypes(['group', 'assignment', 'practice', 'demo', 'survey']));
  assert.deepEqual(out.instances.map((i) => i.id), [1, 2, 4]);
  assert.equal(out.excluded.surveys, 1);
  assert.equal(out.excluded.activityTypeNotSelected, 0);
  assert.equal(out.runsByActivityType.survey, 1);
});

test('unknown or empty selections fall back to group; tests cannot be selected', () => {
  assert.deepEqual(parseActivityTypes([]), ['group']);
  assert.deepEqual(parseActivityTypes('test,bogus'), ['group']);
  assert.deepEqual(parseActivityTypes('assignment,Group'), ['group', 'assignment']);
});
