'use strict';

// Printable consent forms, one per enrolled student, each stamped with the
// student's research study ID (the same S-… ID used in research exports).
//
//   GET    /api/consent/activities/:activityId            template + courses
//   PUT    /api/consent/activities/:activityId/template   upload { filename, data (base64) }
//   DELETE /api/consent/activities/:activityId/template   back to the built-in form
//   GET    /api/consent/activities/:activityId/forms?courseId=…   filled forms

const express = require('express');
const db = require('../db');
const { canUseResearch, accessibleCourseIds } = require('../research/access');
const { courseLabel } = require('../research/service');
const { pseudonym, researchSecret } = require('../research/pseudonym');
const { recordAuditEvent } = require('../utils/auditLogger');
const { ensureConsentTemplateSchema } = require('../utils/consentTemplateSchema');
const { DEFAULT_TEMPLATE_NAME, DEFAULT_TEMPLATE_HTML } = require('./defaultTemplate');
const { ConsentTemplateError, convertUpload, fillTemplate, hasStudyIdPlaceholder } = require('./templates');

const router = express.Router();

// Loads the activity and the courses of its class this user may print for.
async function loadContext(req, res) {
  if (!req.user) {
    res.status(401).json({ error: 'Please log in.' });
    return null;
  }
  if (!canUseResearch(req.user)) {
    res.status(403).json({ error: 'Instructor, creator, or root access required' });
    return null;
  }
  const activityId = Number(req.params.activityId);
  if (!(activityId > 0)) {
    res.status(400).json({ error: 'Invalid activity' });
    return null;
  }
  const [[activity]] = await db.query(
    `SELECT a.id, a.title, a.class_id, pc.created_by AS class_owner
       FROM pogil_activities a
       LEFT JOIN pogil_classes pc ON pc.id = a.class_id
      WHERE a.id = ?`,
    [activityId]
  );
  if (!activity) {
    res.status(404).json({ error: 'Activity not found' });
    return null;
  }
  const allowed = new Set(await accessibleCourseIds(db, req.user));
  const [rows] = await db.query(
    'SELECT id, name, section, semester, year FROM courses WHERE class_id = ? ORDER BY year DESC, id DESC',
    [activity.class_id]
  );
  const courses = rows.filter((c) => allowed.has(c.id)).map((c) => ({ id: c.id, label: courseLabel(c) }));
  const ownsClass = req.user.role === 'root' || activity.class_owner === req.user.id;
  if (!ownsClass && !courses.length) {
    res.status(403).json({ error: 'Only an instructor of this class can manage its consent forms.' });
    return null;
  }
  await ensureConsentTemplateSchema();
  return { activity, courses };
}

async function currentTemplate(activityId) {
  const [[row]] = await db.query(
    `SELECT t.filename, t.html, t.updated_at, u.name AS uploaded_by
       FROM consent_templates t
       LEFT JOIN users u ON u.id = t.uploaded_by
      WHERE t.activity_id = ?`,
    [activityId]
  );
  if (!row) return { source: 'default', filename: DEFAULT_TEMPLATE_NAME, html: DEFAULT_TEMPLATE_HTML, updatedAt: null, uploadedBy: null };
  return { source: 'uploaded', filename: row.filename, html: row.html, updatedAt: row.updated_at, uploadedBy: row.uploaded_by };
}

function describe(template) {
  return { ...template, hasStudyIdPlaceholder: hasStudyIdPlaceholder(template.html) };
}

function fail(res, label, err) {
  if (err instanceof ConsentTemplateError) return res.status(400).json({ error: err.message });
  console.error(`❌ consent ${label}:`, err);
  return res.status(500).json({ error: `Could not ${label}.` });
}

router.get('/activities/:activityId', async (req, res) => {
  try {
    const ctx = await loadContext(req, res);
    if (!ctx) return;
    res.json({
      activity: { id: ctx.activity.id, title: ctx.activity.title },
      courses: ctx.courses,
      template: describe(await currentTemplate(ctx.activity.id)),
    });
  } catch (err) {
    fail(res, 'load the consent form', err);
  }
});

router.put('/activities/:activityId/template', async (req, res) => {
  try {
    const ctx = await loadContext(req, res);
    if (!ctx) return;
    const filename = String(req.body?.filename || '').trim().slice(0, 255);
    if (!filename) return res.status(400).json({ error: 'Missing file name.' });
    const html = await convertUpload(filename, req.body?.data);
    await db.query(
      `INSERT INTO consent_templates (activity_id, filename, html, uploaded_by)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE filename = VALUES(filename), html = VALUES(html), uploaded_by = VALUES(uploaded_by), updated_at = CURRENT_TIMESTAMP`,
      [ctx.activity.id, filename, html, req.user.id]
    );
    await recordAuditEvent('consent_template_uploaded', { req, activityId: ctx.activity.id, details: { filename } });
    res.json({ template: describe(await currentTemplate(ctx.activity.id)) });
  } catch (err) {
    fail(res, 'save the consent form', err);
  }
});

router.delete('/activities/:activityId/template', async (req, res) => {
  try {
    const ctx = await loadContext(req, res);
    if (!ctx) return;
    await db.query('DELETE FROM consent_templates WHERE activity_id = ?', [ctx.activity.id]);
    await recordAuditEvent('consent_template_reset', { req, activityId: ctx.activity.id });
    res.json({ template: describe(await currentTemplate(ctx.activity.id)) });
  } catch (err) {
    fail(res, 'reset the consent form', err);
  }
});

router.get('/activities/:activityId/forms', async (req, res) => {
  try {
    const ctx = await loadContext(req, res);
    if (!ctx) return;
    const courseId = Number(req.query.courseId);
    const course = ctx.courses.find((c) => c.id === courseId);
    if (!course) return res.status(403).json({ error: 'Choose one of your courses for this class.' });

    let secret;
    try {
      secret = researchSecret();
    } catch (err) {
      return res.status(503).json({ error: 'Study IDs are not available: RESEARCH_ID_SECRET is not set on the server.' });
    }

    const [students] = await db.query(
      `SELECT u.id, u.name
         FROM course_enrollments ce
         JOIN users u ON u.id = ce.student_id
        WHERE ce.course_id = ? AND u.role = 'student'
        ORDER BY u.name, u.id`,
      [courseId]
    );
    const template = await currentTemplate(ctx.activity.id);
    const forms = students.map((s) => {
      const studyId = pseudonym('student', s.id, secret);
      return {
        studentName: s.name,
        studyId,
        html: fillTemplate(template.html, { studentName: s.name, studyId, course: course.label }),
      };
    });
    // Printing links names to study IDs, so it is logged.
    await recordAuditEvent('consent_forms_printed', {
      req,
      courseId,
      activityId: ctx.activity.id,
      details: { students: forms.length, template: template.source, filename: template.filename },
    });
    res.json({ course, template: { source: template.source, filename: template.filename }, forms });
  } catch (err) {
    fail(res, 'build the consent forms', err);
  }
});

module.exports = router;
