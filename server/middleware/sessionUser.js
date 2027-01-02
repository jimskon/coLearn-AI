'use strict';

const db = require('../db');

/** The signed-in user for an express session, or null. Used by the API and by live updates. */
async function loadSessionUser(session) {
  if (!session?.userId) return null;
  const [[user]] = await db.query(
    'SELECT id, name, email, role FROM users WHERE id = ?',
    [session.userId]
  );
  return user || null;
}

module.exports = { loadSessionUser };
