'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');

const { pseudonym } = require('../research/pseudonym');

const SECRET = 'test-secret-0123456789';

// In-memory stand-in for the tables the consent routes read.
function fakeDb() {
  const state = {
    templates: new Map(),
    audit: [],
    users: new Map([[1, { id: 1, name: 'Prof', role: 'instructor' }], [9, { id: 9, name: 'Other', role: 'instructor' }]]),
  };
  const db = {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, ' ');
      if (q.includes('FROM pogil_activities a')) {
        return params[0] === 5 ? [[{ id: 5, title: 'Survey', class_id: 3, class_owner: 7 }]] : [[]];
      }
      if (q.includes('SELECT c.id FROM courses c')) return [params[0] === 1 ? [{ id: 11 }] : []];
      if (q.includes('FROM courses WHERE class_id')) return [[{ id: 11, name: 'COMP 118', section: '02', semester: 'Fall', year: 2026 }]];
      if (q.includes('FROM consent_templates t')) {
        const t = state.templates.get(params[0]);
        return [[t ? { ...t, updated_at: '2026-12-01', uploaded_by: 'Prof' } : undefined].filter(Boolean)];
      }
      if (q.startsWith('INSERT INTO consent_templates')) {
        state.templates.set(params[0], { filename: params[1], html: params[2] });
        return [{}];
      }
      if (q.startsWith('DELETE FROM consent_templates')) {
        state.templates.delete(params[0]);
        return [{}];
      }
      if (q.includes('FROM course_enrollments ce')) return [[{ id: 42, name: 'Ada <L>' }, { id: 43, name: 'Ben' }]];
      throw new Error(`unexpected query: ${q}`);
    },
  };
  return { db, state };
}

function loadApp(userId) {
  const { db, state } = fakeDb();
  const stub = (rel, exports) => {
    const p = require.resolve(rel);
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub('../db', db);
  stub('../utils/auditLogger', { recordAuditEvent: async (type, o) => state.audit.push({ type, ...o, req: undefined }) });
  stub('../utils/consentTemplateSchema', { ensureConsentTemplateSchema: async () => {} });
  for (const rel of ['../consent/routes', '../research/service']) delete require.cache[require.resolve(rel)];
  const router = require('../consent/routes');
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use((req, _res, next) => { req.user = state.users.get(userId); next(); });
  app.use('/api/consent', router);
  return { app, state };
}

async function call(app, method, path, body) {
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

test.beforeEach(() => { process.env.RESEARCH_ID_SECRET = SECRET; });

test('lists the course and the built-in template', async () => {
  const { app } = loadApp(1);
  const res = await call(app, 'GET', '/api/consent/activities/5');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.courses, [{ id: 11, label: 'COMP 118 · §02 · Fall 2026' }]);
  assert.equal(res.body.template.source, 'default');
  assert.equal(res.body.template.hasStudyIdPlaceholder, true);
});

test('an instructor without a course in the class is refused', async () => {
  const { app } = loadApp(9);
  assert.equal((await call(app, 'GET', '/api/consent/activities/5')).status, 403);
});

test('forms: one per student with the research study ID, escaped name, and an audit entry', async () => {
  const { app, state } = loadApp(1);
  const res = await call(app, 'GET', '/api/consent/activities/5/forms?courseId=11');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.forms.map((f) => f.studyId), [pseudonym('student', 42, SECRET), pseudonym('student', 43, SECRET)]);
  assert.match(res.body.forms[0].html, new RegExp(`Ada &lt;L&gt;.*${res.body.forms[0].studyId}`, 's'));
  assert.equal(state.audit.at(-1).type, 'consent_forms_printed');
  assert.equal(state.audit.at(-1).details.students, 2);
});

test('forms for a course outside the class are refused', async () => {
  const { app } = loadApp(1);
  assert.equal((await call(app, 'GET', '/api/consent/activities/5/forms?courseId=99')).status, 403);
});

test('forms explain a missing RESEARCH_ID_SECRET', async () => {
  delete process.env.RESEARCH_ID_SECRET;
  const { app } = loadApp(1);
  const res = await call(app, 'GET', '/api/consent/activities/5/forms?courseId=11');
  assert.equal(res.status, 503);
  assert.match(res.body.error, /RESEARCH_ID_SECRET/);
});

test('upload replaces the template; reset brings back the built-in one', async () => {
  const { app } = loadApp(1);
  const data = Buffer.from('My consent for {{student_name}}.').toString('base64');
  const up = await call(app, 'PUT', '/api/consent/activities/5/template', { filename: 'mine.txt', data });
  assert.equal(up.status, 200);
  assert.equal(up.body.template.source, 'uploaded');
  assert.equal(up.body.template.hasStudyIdPlaceholder, false);

  const forms = await call(app, 'GET', '/api/consent/activities/5/forms?courseId=11');
  assert.match(forms.body.forms[1].html, /consent-ids.*Ben.*S-[0-9a-f]{12}[\s\S]*My consent for Ben\./);

  const bad = await call(app, 'PUT', '/api/consent/activities/5/template', { filename: 'x.pdf', data });
  assert.equal(bad.status, 400);

  const reset = await call(app, 'DELETE', '/api/consent/activities/5/template');
  assert.equal(reset.body.template.source, 'default');
});
