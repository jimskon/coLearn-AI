// One-time codes for registration and password reset, and the limits around them.
//
// Everything here lives in this process's memory (the app runs as one process):
// a restart forgets the counts and any unused reset codes, and the user simply
// asks for a new code.
const crypto = require('node:crypto');

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const CODE_TTL_MINUTES = 15;
const CODE_TTL_MS = CODE_TTL_MINUTES * MINUTE_MS;
const MAX_GUESSES_PER_CODE = 5;

// Per email address. The daily limit also bounds how many guesses anyone can
// make against one account in a day (10 codes x 5 guesses, out of 900,000).
const EMAIL_REQUEST_LIMITS = [
  { max: 3, windowMs: 15 * MINUTE_MS },
  { max: 10, windowMs: DAY_MS },
];
// Per network address. Generous, because a whole class can share one.
const IP_REQUEST_LIMITS = [{ max: 200, windowMs: 60 * MINUTE_MS }];
const GUESS_LIMITS = [{ max: MAX_GUESSES_PER_CODE, windowMs: CODE_TTL_MS }];

function generateCode() {
  return crypto.randomInt(100000, 1000000).toString();
}

// Counts events per key. hit(key) records one and returns 0, or returns how
// many milliseconds to wait (and records nothing) when a limit is reached.
function createLimiter(limits) {
  const longestMs = Math.max(...limits.map(({ windowMs }) => windowMs));
  const hits = new Map(); // key -> times, oldest first
  let lastSweep = Date.now();

  function recent(key, now) {
    return (hits.get(key) || []).filter((time) => now - time < longestMs);
  }

  function sweep(now) {
    if (now - lastSweep < MINUTE_MS) return;
    lastSweep = now;
    for (const key of hits.keys()) {
      if (recent(key, now).length === 0) hits.delete(key);
    }
  }

  return {
    hit(key) {
      const now = Date.now();
      sweep(now);
      const times = recent(key, now);
      let waitMs = 0;
      for (const { max, windowMs } of limits) {
        const inWindow = times.filter((time) => now - time < windowMs);
        if (inWindow.length >= max) {
          waitMs = Math.max(waitMs, inWindow[inWindow.length - max] + windowMs - now);
        }
      }
      if (waitMs > 0) return waitMs;
      times.push(now);
      hits.set(key, times);
      return 0;
    },
  };
}

// Reset codes by user id: one live code per user, used at most once.
function createResetCodes() {
  const codes = new Map(); // user id -> { code, expiresAt, guessesLeft }

  return {
    issue(userId) {
      const code = generateCode();
      codes.set(userId, {
        code,
        expiresAt: Date.now() + CODE_TTL_MS,
        guessesLeft: MAX_GUESSES_PER_CODE,
      });
      return code;
    },
    // True if the code is right; it cannot be used again.
    redeem(userId, code) {
      const entry = codes.get(userId);
      if (!entry) return false;
      if (Date.now() >= entry.expiresAt) {
        codes.delete(userId);
        return false;
      }
      entry.guessesLeft -= 1;
      const matches = entry.code === code;
      if (matches || entry.guessesLeft <= 0) codes.delete(userId);
      return matches;
    },
  };
}

module.exports = {
  CODE_TTL_MINUTES,
  MAX_GUESSES_PER_CODE,
  EMAIL_REQUEST_LIMITS,
  IP_REQUEST_LIMITS,
  GUESS_LIMITS,
  generateCode,
  createLimiter,
  createResetCodes,
};
