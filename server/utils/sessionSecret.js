const crypto = require('node:crypto');

// Values from the old code and the example config files: public, so no secret.
const PUBLIC_VALUES = new Set(['supersecret', 'replace_with_a_long_random_secret', 'replace_me']);

// The key that signs session cookies. In production a missing one stops the
// server. Elsewhere a random one is made up for this run; sessions are kept in
// memory, so they end at a restart anyway.
function resolveSessionSecret(env = process.env) {
  const secret = String(env.SESSION_SECRET || '').trim();
  if (secret && !PUBLIC_VALUES.has(secret)) return secret;

  const problem = secret
    ? 'SESSION_SECRET is still an example value'
    : 'SESSION_SECRET is not set';
  if (String(env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    throw new Error(
      `${problem}. Set it to a long random value in server/.env (for example from "openssl rand -hex 32"), then restart.`
    );
  }
  console.warn(`[session] ${problem}; using a random one for this run.`);
  return crypto.randomBytes(32).toString('hex');
}

module.exports = { resolveSessionSecret };
