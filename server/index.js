const path = require('path');
require('dotenv').config({
  path: path.join(__dirname, '.env'),
  override: process.env.DOTENV_OVERRIDE !== 'false'
});
// Before anything else starts: in production this stops the server if unset.
const sessionSecret = require('./utils/sessionSecret').resolveSessionSecret();

const express = require('express');
const { recordActivity } = require('./research/activityRecorder');

// Keys a student types into (answers, code cells, table cells, shared files),
// not AI feedback/status echoes such as 1aF1 or 1aFM.
function isStudentAnswerKey(key) {
  return /^(\d+[a-z]+(code\d+|table\d+cell\d+_\d+)?|file:[A-Za-z0-9._-]+)$/.test(String(key || ''));
}
const cors = require('cors');
const fs = require('fs');
const session = require('express-session');

const app = express();                 // ✅ app is created FIRST
// nginx runs on this machine and passes on the visitor's address and whether
// they used https (X-Forwarded-For, X-Forwarded-Proto). Believe only it.
app.set('trust proxy', 'loopback');
const PORT = process.env.PORT || 4000;
// nginx reaches the API on localhost; set LISTEN_HOST=0.0.0.0 only if it must be reachable directly.
const HOST = process.env.LISTEN_HOST || '127.0.0.1';
const aiRoutes = require('./ai/routes');

require('./heartbeatCleaner');
require('./research/autoEnd').startAutoEnd();
const db = require('./db'); // Make sure db is accessible

const staticDir = path.join(__dirname, '../client/dist');
// Activity bundles (a whole class's markup) are well over the 100 KB default.
// Keep this under nginx's client_max_body_size (25m).
app.use(express.json({ limit: '20mb' }));

const normalizeOrigin = (origin) => origin.replace(/\/+$/, '');

const configuredOrigins = new Set(
  (process.env.CLIENT_ORIGIN || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
    .map(normalizeOrigin)
);

if (configuredOrigins.size === 0) {
  console.warn('[cors] CLIENT_ORIGIN is empty; browser-origin requests will be rejected.');
}

const corsOptions = {
  origin: (origin, cb) => {
    if (!origin) return cb(null, true); // allow curl/health checks
    if (configuredOrigins.has(normalizeOrigin(origin))) return cb(null, true);
    return cb(new Error("Not allowed by CORS"));
  },
  credentials: true,
  methods: ["GET","POST","PUT","DELETE","OPTIONS"],
  allowedHeaders: ["Content-Type","Authorization"]
};

app.use(cors(corsOptions));

app.options("*", cors(corsOptions));
app.use((req, res, next) => {
  res.setHeader('X-POGIL-PID', String(process.pid));
  next();
});

app.use('/api/ai', (req, res, next) => {
  console.log('*** HIT /api/ai ***', req.method, req.originalUrl, 'pid=', process.pid);
  next();
});

app.use('/api/ai', aiRoutes);

app.use(session({
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: 'auto', // Secure over https (see trust proxy above), plain over local http
    maxAge: 1000 * 60 * 60 * 24, // 1 day
  }
}));

// ✅ Restore req.user from session if available
app.use(async (req, res, next) => {
  if (req.session.userId && !req.user) {
    try {
      const [[user]] = await db.query(
        'SELECT id, name, email, role FROM users WHERE id = ?',
        [req.session.userId]
      );
      if (user) {
        req.user = user;
        //console.log('✅ req.user restored from session:', req.user);
      }
    } catch (err) {
      console.error('❌ Error restoring user from session:', err);
    }
  }
  next();
});

console.log('Resolved staticDir:', staticDir);

// Serve Skulpt and other static assets
app.use(express.static(path.join(__dirname, '../public')));

// ✅ Serve frontend static assets
app.use(express.static(staticDir));

// ✅ Register API routes
// Trial Run (activity editor) needs the signed-in user, so it is mounted here,
// after the session, unlike the other /api/ai routes above.
app.post('/api/ai/trial-answer', require('./ai/grading').trialAnswerHttp);
app.post('/api/ai/trial-judge', require('./ai/grading').trialJudgeHttp);
app.use('/api/auth', require('./auth/routes'));
app.use('/api/users', require('./users/routes'));
app.use('/api/courses', require('./courses/routes'));
app.use('/api/activities', require('./activities/routes'));
app.use('/api/groups', require('./groups/routes'));
app.use('/api/responses', require('./responses/routes'));
app.use('/api/events', require('./events/routes'));
app.use('/api/classes', require('./classes/routes'));
app.use('/api/activity-instances', require('./activity_instances/routes'));
app.use('/api/demo', require('./demo/routes'));
app.use('/api/audit', require('./audit/routes'));
app.use('/api/stats', require('./stats/routes'));
app.use('/api/research', require('./research/routes'));
app.use('/api/runtime', require('./runtime/routes'));


// Log and handle unmatched API routes first
app.use('/api', (req, res, next) => {
  console.warn(`⚠️ Unknown API route accessed: ${req.method} ${req.originalUrl}`);
  res.status(404).json({ error: 'API route not found' });
});

// Let React handle all non-API paths
app.all('*', (req, res) => {
  console.log(`📦 React route hit: ${req.method} ${req.originalUrl}`);
  res.sendFile(path.resolve(staticDir, 'index.html'));
});

const http = require('http');
const { Server } = require('socket.io');

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*', // 🔐 Change this to your frontend URL in production
    methods: ['GET', 'POST']
  }
});

global.io = io;

function roomOfInstance(instanceId) {
  return `instance-${instanceId}`;
}

global.emitInstanceState = function emitInstanceState(instanceId, patch) {
  global.io.to(roomOfInstance(instanceId)).emit('instance:state', {
    instanceId,
    patch,
    ts: Date.now(),
  });
};

global.emitResponsePatch = function emitResponsePatch(instanceId, key, value, meta = {}) {
  global.io.to(roomOfInstance(instanceId)).emit('response:patch', {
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
  global.io.to(roomOfInstance(instanceId)).emit('ai:turn', {
    instanceId,
    baseQid,
    ...payload, // { qid, turn }
    ts: Date.now(),
  });
};

global.emitAIPatch = function emitAIPatch(instanceId, qid, patch) {
  global.io.to(roomOfInstance(instanceId)).emit('ai:patch', {
    instanceId,
    qid,
    ...patch, // { f1, fm, af }
    ts: Date.now(),
  });
};



io.on('connection', (socket) => {
  console.log('🔌 Socket.IO client connected', socket.id);

  socket.on('instance:join', ({ instanceId }) => {
    socket.join(`instance-${instanceId}`);
    console.log(`👥 Client joined room instance-${instanceId}`);
  });

  // Back-compat: old joinRoom
  socket.on('joinRoom', (instanceId) => {
    socket.join(`instance-${instanceId}`);
    console.log(`👥 Client joined room instance-${instanceId} (legacy)`);
  });

  // Typing / observer sync (not authoritative)
  socket.on('response:update', ({ instanceId, responseKey, value, answeredBy }) => {
    if (isStudentAnswerKey(responseKey)) recordActivity(instanceId, answeredBy, 'edits');
    socket.to(`instance-${instanceId}`).emit('response:update', {
      instanceId,
      responseKey,
      value,
      answeredBy,
      ts: Date.now(),
    });
  });

  // New name (preferred)
  socket.on('response:upsert', ({ instanceId, key, value, answeredBy }) => {
    if (isStudentAnswerKey(key)) recordActivity(instanceId, answeredBy, 'edits');
    socket.to(`instance-${instanceId}`).emit('response:patch', {
      instanceId,
      key,
      value,
      answeredBy,
      ts: Date.now(),
    });
  });

  // Code feedback / AI guidance relay (non-authoritative UI hints)
  socket.on('feedback:update', ({ instanceId, responseKey, feedback, followup }) => {
    socket.to(`instance-${instanceId}`).emit('feedback:update', {
      instanceId,
      responseKey,
      feedback,
      followup,
      ts: Date.now(),
    });
  });

  // Optional: socket-based presence ping
  socket.on('presence:ping', ({ instanceId, userId }) => {
    // implement presence map later; for now just accept
  });

  socket.on('disconnect', () => {
    console.log('❌ Socket.IO client disconnected', socket.id);
  });
});


server.listen(PORT, HOST, () => {
  console.log(`ITS server with Socket.IO running on ${HOST}:${PORT}`);
});
