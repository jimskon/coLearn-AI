const assert = require('node:assert/strict');
const test = require('node:test');

const {
  EMAIL_REQUEST_LIMITS,
  MAX_GUESSES_PER_CODE,
  generateCode,
  createLimiter,
  createResetCodes,
} = require('../auth/codes');

const MINUTE = 60 * 1000;
const START = 1_800_000_000_000;

function fakeClock(t) {
  let now = START;
  t.mock.method(Date, 'now', () => now);
  return (minutes) => { now = START + minutes * MINUTE; };
}

test('codes are six digits and do not come from Math.random', (t) => {
  t.mock.method(Math, 'random', () => { throw new Error('Math.random used'); });
  for (let i = 0; i < 200; i += 1) assert.match(generateCode(), /^[1-9]\d{5}$/);
});

test('email limit: 3 codes in 15 minutes and 10 in a day', (t) => {
  const at = fakeClock(t);
  const limiter = createLimiter(EMAIL_REQUEST_LIMITS);

  for (let i = 0; i < 3; i += 1) assert.equal(limiter.hit('a'), 0);
  assert.equal(limiter.hit('a'), 15 * MINUTE);
  assert.equal(limiter.hit('b'), 0, 'other addresses are not affected');

  at(15);
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.hit('a'), 0);
  at(30);
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.hit('a'), 0);
  at(45);
  assert.equal(limiter.hit('a'), 0);
  assert.equal(limiter.hit('a'), (24 * 60 - 45) * MINUTE);

  at(24 * 60);
  assert.equal(limiter.hit('a'), 0);
});

test('refused requests do not extend the wait', (t) => {
  const at = fakeClock(t);
  const limiter = createLimiter([{ max: 1, windowMs: 10 * MINUTE }]);
  assert.equal(limiter.hit('a'), 0);
  at(9);
  assert.equal(limiter.hit('a'), MINUTE);
  at(10);
  assert.equal(limiter.hit('a'), 0);
});

test('reset codes: one use, one live code per user, expiry, guess limit', (t) => {
  const at = fakeClock(t);
  const codes = createResetCodes();

  const first = codes.issue(1);
  assert.equal(codes.redeem(2, first), false, 'another user cannot use it');
  assert.equal(codes.redeem(1, first), true);
  assert.equal(codes.redeem(1, first), false, 'used once');

  const guessed = codes.issue(1);
  for (let i = 0; i < MAX_GUESSES_PER_CODE - 1; i += 1) assert.equal(codes.redeem(1, 'wrong'), false);
  assert.equal(codes.redeem(1, guessed), true, 'the last allowed guess still counts');

  const spent = codes.issue(1);
  for (let i = 0; i < MAX_GUESSES_PER_CODE; i += 1) codes.redeem(1, 'wrong');
  assert.equal(codes.redeem(1, spent), false);

  const expiring = codes.issue(1);
  at(15);
  assert.equal(codes.redeem(1, expiring), false);
});
