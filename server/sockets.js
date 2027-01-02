'use strict';

// Live updates (Socket.IO): typing, AI feedback, and run state shared by
// everyone looking at the same run (activity instance).
//
// The same rules as the API (middleware/access.js) apply:
//   - only origins listed in CLIENT_ORIGIN may connect;
//   - a connection needs a signed-in session;
//   - joining a run needs access to it, and messages are relayed only from
//     sockets that joined it, under the user id of the session.

const { Server } = require('socket.io');
const { loadSessionUser } = require('./middleware/sessionUser');
const { studentViewUser } = require('./courses/testStudent');
const { isDemoGuest, runAccess, readId } = require('./middleware/access');
const { recordActivity } = require('./research/activityRecorder');

const runRoom = (instanceId) => `instance-${Number(instanceId)}`;
const userRoom = (userId) => `user-${Number(userId)}`;
const sessionRoom = (sessionId) => `session-${sessionId}`;

// Keys a student types into (answers, code cells, table cells, shared files),
// not AI feedback/status echoes such as 1aF1 or 1aFM.
function isStudentAnswerKey(key) {
  return /^(\d+[a-z]+(code\d+|table\d+cell\d+_\d+)?|file:[A-Za-z0-9._-]+)$/.test(String(key || ''));
}

// The client reads `code`: 'signed-out' asks the user to log in again.
function refusal(code, message) {
  const err = new Error(message);
  err.data = { code };
  return err;
}

/**
 * @param {import('http').Server} server
 * @param {object} options
 * @param {Function} options.sessionMiddleware the app's express-session
 * @param {(origin?: string) => boolean} options.isAllowedOrigin
 */
function attachSockets(server, { sessionMiddleware, isAllowedOrigin }) {
  const io = new Server(server, {
    cors: {
      origin: (origin, cb) => cb(null, isAllowedOrigin(origin)),
      credentials: true,
      methods: ['GET', 'POST'],
    },
    // CORS does not apply to WebSockets, so the origin is checked here as well.
    allowRequest: (req, cb) => cb(null, isAllowedOrigin(req.headers.origin)),
  });

  io.engine.use(sessionMiddleware);

  io.use(async (socket, next) => {
    try {
      let user = await loadSessionUser(socket.request.session);
      if (!user) return next(refusal('signed-out', 'Please log in.'));
      const asStudentOf = socket.handshake.auth?.studentView;
      if (asStudentOf) user = await studentViewUser(user, asStudentOf);
      if (!user) return next(refusal('forbidden', 'You cannot view this class as a student.'));
      socket.data.user = user;
      return next();
    } catch (err) {
      console.error('❌ Could not load the user for a live connection:', err);
      return next(refusal('unavailable', 'Could not check your login.'));
    }
  });

  io.on('connection', (socket) => {
    const { user } = socket.data;
    socket.join([userRoom(user.id), sessionRoom(socket.request.sessionID)]);

    // A malformed message must not take the server down.
    const on = (event, handler) => socket.on(event, async (...args) => {
      try {
        await handler(...args);
      } catch (err) {
        console.error(`❌ live message ${event} failed:`, err?.message || err);
      }
    });

    // Access checks still running, by run id. Messages sent right behind a
    // join wait for its check instead of being dropped.
    const checking = new Map();

    async function joinRun(rawId, ack) {
      const reply = typeof ack === 'function' ? ack : () => {};
      const instanceId = readId(rawId);
      if (!instanceId) return reply({ ok: false, code: 'bad-id' });

      const check = runAccess(user, instanceId).then(
        (access) => (['manager', 'assistant', 'member'].includes(access) ? 'ok' : 'forbidden'),
        (err) => {
          console.error('❌ live access check failed:', err);
          return 'unavailable';
        }
      );
      checking.set(instanceId, check);
      const result = await check;
      // Left, or asked to join again, while this check was running.
      if (checking.get(instanceId) !== check) return reply({ ok: false, code: 'superseded' });
      checking.delete(instanceId);

      if (result !== 'ok') {
        socket.leave(runRoom(instanceId));
        return reply({ ok: false, code: result });
      }
      if (socket.connected) socket.join(runRoom(instanceId));
      return reply({ ok: true, userId: user.id, demoGuest: isDemoGuest(user) });
    }

    /** Calls send(instanceId, room) if this socket has joined the run named in msg. */
    async function fromJoined(msg, send) {
      const instanceId = readId(msg?.instanceId);
      if (!instanceId) return;
      if (checking.has(instanceId)) await checking.get(instanceId);
      if (socket.rooms.has(runRoom(instanceId))) send(instanceId, socket.to(runRoom(instanceId)));
    }

    on('instance:join', (msg, ack) => joinRun(msg?.instanceId, ack));
    // Back-compat: old joinRoom
    on('joinRoom', (instanceId, ack) => joinRun(instanceId, ack));

    on('instance:leave', (msg) => {
      const instanceId = readId(msg?.instanceId);
      if (!instanceId) return;
      checking.delete(instanceId);
      socket.leave(runRoom(instanceId));
    });

    // Typing / observer sync (not authoritative)
    on('response:update', (msg) => fromJoined(msg, (instanceId, others) => {
      const { responseKey, value } = msg;
      if (isStudentAnswerKey(responseKey)) recordActivity(instanceId, user.id, 'edits');
      others.emit('response:update', {
        instanceId, responseKey, value, answeredBy: user.id, ts: Date.now(),
      });
    }));

    // New name (preferred)
    on('response:upsert', (msg) => fromJoined(msg, (instanceId, others) => {
      const { key, value } = msg;
      if (isStudentAnswerKey(key)) recordActivity(instanceId, user.id, 'edits');
      others.emit('response:patch', {
        instanceId, key, value, answeredBy: user.id, ts: Date.now(),
      });
    }));

    // Code feedback / AI guidance relay (non-authoritative UI hints)
    on('feedback:update', (msg) => fromJoined(msg, (instanceId, others) => {
      const { responseKey, feedback, followup } = msg;
      others.emit('feedback:update', {
        instanceId, responseKey, feedback, followup, ts: Date.now(),
      });
    }));
  });

  global.io = io;

  global.emitInstanceState = function emitInstanceState(instanceId, patch) {
    io.to(runRoom(instanceId)).emit('instance:state', {
      instanceId,
      patch,
      ts: Date.now(),
    });
  };

  global.emitResponsePatch = function emitResponsePatch(instanceId, key, value, meta = {}) {
    io.to(runRoom(instanceId)).emit('response:patch', {
      instanceId,
      key,
      value,
      ...meta,
      ts: Date.now(),
    });
  };

  // One completed AI exchange (student prompt + AI reply) on an activity instance.
  // Observers use this to grow the transcript live without refetching.
  global.emitAiTurn = function emitAiTurn(instanceId, baseQid, payload) {
    io.to(runRoom(instanceId)).emit('ai:turn', {
      instanceId,
      baseQid,
      ...payload, // { qid, turn }
      ts: Date.now(),
    });
  };

  global.emitAIPatch = function emitAIPatch(instanceId, qid, patch) {
    io.to(runRoom(instanceId)).emit('ai:patch', {
      instanceId,
      qid,
      ...patch, // { f1, fm, af }
      ts: Date.now(),
    });
  };

  // The reply to a question group, for everyone in the group (coaching/).
  global.emitCoaching = function emitCoaching(instanceId, state) {
    io.to(runRoom(instanceId)).emit('coaching:update', { instanceId, state, ts: Date.now() });
  };

  // Access is checked when joining, so end it when it is taken away later.
  global.endLiveSession = function endLiveSession(sessionId) {
    io.in(sessionRoom(sessionId)).disconnectSockets();
  };
  global.endLiveAccess = function endLiveAccess(instanceId, userId) {
    io.in(userRoom(userId)).socketsLeave(runRoom(instanceId));
  };

  return io;
}

module.exports = { attachSockets };
