import test from 'node:test';
import assert from 'node:assert/strict';
import { asksForCode, askDelay, clockOffset, keepAsking, testClock } from '../src/pages/run-activity/testStart.js';

const start = new Date('2026-12-01T10:00:00Z');
const end = new Date('2026-12-01T10:30:00Z');
const at = (time) => new Date(`2026-12-01T${time}Z`).getTime();
const clock = (time, more) => testClock({ start, end, now: at(time), ...more });

test('a test is locked until its start, then runs to its end', () => {
  assert.deepEqual(clock('09:58:30'), { lockedBefore: true, lockedAfter: false, remainingSeconds: 90, expired: false });
  assert.equal(clock('09:59:59.999').lockedBefore, true);
  assert.deepEqual(clock('10:00:00'), { lockedBefore: false, lockedAfter: false, remainingSeconds: 1800, expired: false });
  assert.deepEqual(clock('10:30:00'), { lockedBefore: false, lockedAfter: false, remainingSeconds: 0, expired: true });
  assert.deepEqual(clock('09:00:00', { submitted: true }), { lockedBefore: false, lockedAfter: true, remainingSeconds: 0, expired: false });
});

test('the access code is for taking a test, not for looking at it afterwards', () => {
  const withCode = { has_access_code: true, submitted_at: null };
  const student = { isStudent: true };
  assert.equal(asksForCode(withCode, student), true);
  assert.equal(asksForCode({ ...withCode, code_entered: true }, student), false);
  assert.equal(asksForCode({ ...withCode, submitted_at: '2026-12-01 10:20:00' }, student), false);
  assert.equal(asksForCode({ has_access_code: false }, student), false);
  assert.equal(asksForCode(withCode, { ...student, over: true }), false, 'nothing left to take');
  assert.equal(asksForCode(withCode, { isStudent: false }), false);
  assert.equal(asksForCode(null, student), false, 'while the page loads');
});

test('the page goes by the server\'s clock, however wrong its own is', () => {
  for (const wrong of [-3600_000, 0, 5 * 60_000]) {
    const own = (time) => at(time) + wrong;
    const offset = clockOffset(at('09:50:00'), own('09:50:00'));
    assert.equal(testClock({ start, end, now: own('09:59:59') + offset }).lockedBefore, true);
    assert.equal(testClock({ start, end, now: own('10:00:01') + offset }).lockedBefore, false);
  }
  assert.equal(clockOffset(undefined), 0, 'an older server does not say');
});

test('a class does not ask all at once, and asks less often while it gets no answer', () => {
  assert.deepEqual([askDelay(0, 0), askDelay(0, 0.5), askDelay(0, 1)], [0, 1500, 3000]);
  const slowest = [1, 2, 3, 4, 5, 50].map((tries) => askDelay(tries, 1));
  assert.deepEqual(slowest, [1500, 3000, 6000, 12000, 15000, 15000]);
  assert.ok([1, 2, 3, 50].every((tries) => askDelay(tries, 0) >= 750), 'never in a tight loop');
});

test('the questions are asked for until they are there', async () => {
  const timers = [];
  const cleared = [];
  let asked = 0;
  const stop = keepAsking(async () => { asked += 1; }, {
    delay: (tries) => tries * 10,
    setTimer: (run, ms) => { timers.push({ run, ms }); return timers.length; },
    clearTimer: (id) => cleared.push(id),
  });
  assert.equal(asked, 0);
  await timers[0].run();
  await timers[1].run();
  assert.equal(asked, 2);
  assert.deepEqual(timers.map((t) => t.ms), [0, 10, 20]);
  stop();
  assert.deepEqual(cleared, [3]);

  // They came: the page stops while its last request is still finishing.
  let finish;
  const more = [];
  const stopNow = keepAsking(() => new Promise((resolve) => { finish = resolve; }), {
    setTimer: (run) => { more.push(run); return more.length; }, clearTimer: () => {},
  });
  const last = more[0]();
  stopNow();
  finish();
  await last;
  assert.equal(more.length, 1);
});
