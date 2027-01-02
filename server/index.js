const path = require('path');
require('dotenv').config({
  path: path.join(__dirname, '.env'),
  override: process.env.DOTENV_OVERRIDE !== 'false'
});
// Before anything else starts: in production this stops the server if unset.
const sessionSecret = require('./utils/sessionSecret').resolveSessionSecret();

const express = require('express');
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
const { loadSessionUser } = require('./middleware/sessionUser');
const { studentView, HEADER: STUDENT_VIEW_HEADER } = require('./courses/testStudent');
const { attachSockets } = require('./sockets');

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

// No origin: curl, health checks. Also used for live updates (sockets.js).
const isAllowedOrigin = (origin) => !origin || configuredOrigins.has(normalizeOrigin(origin));

const corsOptions = {
  origin: (origin, cb) => {
    if (isAllowedOrigin(origin)) return cb(null, true);
    return cb(new Error("Not allowed by CORS"));
  },
  credentials: true,
  methods: ["GET","POST","PUT","DELETE","OPTIONS"],
  allowedHeaders: ["Content-Type","Authorization",STUDENT_VIEW_HEADER]
};

app.use(cors(corsOptions));

app.options("*", cors(corsOptions));
app.use((req, res, next) => {
  res.setHeader('X-POGIL-PID', String(process.pid));
  next();
});

const sessionMiddleware = session({
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: 'auto', // Secure over https (see trust proxy above), plain over local http
    maxAge: 1000 * 60 * 60 * 24, // 1 day
  }
});
app.use(sessionMiddleware);

// ✅ Restore req.user from session if available
app.use(async (req, res, next) => {
  if (!req.user) {
    try {
      const user = await loadSessionUser(req.session);
      if (user) req.user = user;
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
// These need the signed-in user, so they must stay after the session above.
app.use('/api', studentView);
app.use('/api/ai', (req, res, next) => {
  console.log('*** HIT /api/ai ***', req.method, req.originalUrl, 'pid=', process.pid);
  next();
});
app.use('/api/ai', require('./ai/outdatedPage').outdatedPage);
app.use('/api/ai', aiRoutes);
app.post('/api/ai/trial-answer', require('./ai/grading').trialAnswerHttp);
app.post('/api/ai/trial-judge', require('./ai/grading').trialJudgeHttp);
app.use('/api/ai-models', require('./ai_models/routes'));
app.use('/api/coaching', require('./coaching/routes'));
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

const server = http.createServer(app);
attachSockets(server, { sessionMiddleware, isAllowedOrigin });

server.listen(PORT, HOST, () => {
  console.log(`ITS server with Socket.IO running on ${HOST}:${PORT}`);
});
