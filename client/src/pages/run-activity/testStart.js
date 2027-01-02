// Waiting for a timed test to start.
//
// The server keeps the questions back until the start, and until the access code
// is entered if the test has one (server/courses/schedule.js),
// so an open page has to ask for them then. It goes by the server's clock, and
// the pages of a class do not all ask in the same second.

const SPREAD_MS = 3000;
const FIRST_RETRY_MS = 1500;
const LONGEST_RETRY_MS = 15000;

/** What to add to this computer's time to get the server's. 0 when the server did not say. */
export function clockOffset(serverNow, receivedAt = Date.now()) {
  return Number.isFinite(serverNow) ? serverNow - receivedAt : 0;
}

/** Where a test is in its window, by the server's clock. */
export function testClock({ start, end, submitted = false, now }) {
  if (submitted) return { lockedBefore: false, lockedAfter: true, remainingSeconds: 0, expired: false };
  const lockedBefore = now < start.getTime();
  const until = lockedBefore ? start : end;
  const remainingSeconds = Math.max(0, Math.floor((until.getTime() - now) / 1000));
  return { lockedBefore, lockedAfter: false, remainingSeconds, expired: !lockedBefore && remainingSeconds === 0 };
}

/** How long to wait before asking for the questions: `tries` is how often this page has asked since the start. */
export function askDelay(tries, random = Math.random()) {
  if (tries === 0) return random * SPREAD_MS;
  const longest = Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** (tries - 1));
  return longest * (0.5 + random / 2);
}

/** Calls ask() until the returned function is called. ask() must not throw. */
export function keepAsking(ask, { delay = askDelay, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let tries = 0;
  let timer = null;
  let stopped = false;
  const next = () => {
    timer = setTimer(async () => {
      await ask();
      tries += 1;
      if (!stopped) next();
    }, delay(tries));
  };
  next();
  return () => {
    stopped = true;
    clearTimer(timer);
  };
}

/**
 * Whether the page asks for the access code. It is for taking the test: nobody
 * needs it to look at a test they handed in, or once the test is over. A
 * reopened test asks again. The server knows who entered it.
 */
export function asksForCode(activity, { isStudent, over = false }) {
  return !!isStudent && !over && !!activity?.has_access_code && !activity.submitted_at && !activity.code_entered;
}
