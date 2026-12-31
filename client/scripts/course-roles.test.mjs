import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLE_LABELS, runsClass, staffCard } from '../src/utils/classPages.js';

const activity = { activity_id: 5, title: 'Loops', activity_type: 'group', authored_mode: 'group', counts: null };

test('everyone but a student runs the class', () => {
  for (const my_role of ['instructor', 'co-instructor', 'ta']) {
    assert.equal(runsClass({ my_role }), true);
    assert.ok(ROLE_LABELS[my_role]);
  }
  assert.equal(runsClass({ my_role: 'student' }), false);
  assert.equal(runsClass(undefined), false);
});

test('a TA cannot set an activity up, but can run it', () => {
  assert.equal(staffCard(activity, 1).main.label, 'Set up');
  assert.equal(staffCard(activity, 1, { canManage: false }).main, null);
  const ready = { ...activity, counts: { runs: 2, finished: 0, working: 1, submitted: 0, to_review: 0 } };
  assert.equal(staffCard(ready, 1, { canManage: false }).main.label, 'Run live');
});
