const express = require('express');
const router = express.Router();
const controller = require('./controller');
const { google } = require('googleapis');
const { authorize } = require('../utils/googleAuth');
const { extractGoogleFileId } = require('../utils/googleIds');
const requireAuth = require('../middleware/requireAuth');
const {
  requireActivityEditor,
  requireActivityReader,
  requireClassEditor,
  requireCourseManager,
  requireRealStaff,
} = require('../middleware/access');

// Authoring routes: staff only. Students read an activity through their run
// (/api/activity-instances/:id/preview-doc).
router.use(requireAuth);
const editor = requireActivityEditor();
const reader = requireActivityReader();

// ==========================
// Activity CRUD Endpoints
// ==========================

// GET /activities
router.get('/', requireRealStaff, controller.getAllActivities);

// POST /activities
router.post('/', requireClassEditor((req) => req.body?.class_id), controller.createActivity);


// ==========================
// Google Sheets Preview
// ==========================

// GET /activities/preview?sheetUrl=...
router.get('/preview', requireRealStaff, async (req, res) => {
  const { sheetUrl } = req.query;
  const sheetId = extractGoogleFileId(sheetUrl);
  if (!sheetId) {
    return res.status(400).json({ error: 'Invalid sheetUrl format' });
  }

  try {
    const auth = await authorize();
    const sheets = google.sheets({ version: 'v4', auth });

    const range = 'Sheet1'; // or auto-detect

    const result = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range,
    });

    res.json({ data: result.data.values });
  } catch (err) {
    console.error("Error fetching sheet data:", err);
    res.status(500).send('Error fetching sheet data');
  }
});

// ==========================
// Google Docs Preview
// ==========================

// ==========================
// Google Docs Preview
// ==========================

// GET /activities/preview-doc?docUrl=...
router.get('/preview-doc', requireRealStaff, async (req, res) => {
  const rawUrl = req.query.docUrl;
  //console.log("Previewing doc:", rawUrl);

  if (!rawUrl || rawUrl === 'undefined') {
    console.warn("📛 Missing or invalid docUrl:", rawUrl);
    return res.status(400).json({ error: 'Missing or invalid docUrl' });
  }

  let docId;
  try {
    docId = extractGoogleFileId(rawUrl);
    if (!docId) {
      throw new Error("Could not extract documentId from URL");
    }
    //console.log("✅ Extracted docId:", docId);
  } catch (err) {
    console.error("📛 Invalid docUrl format:", rawUrl, err.message);
    return res.status(400).json({ error: 'Invalid docUrl format' });
  }

  try {
    const auth = await authorize();
    const docs = google.docs({ version: 'v1', auth });

    const doc = await docs.documents.get({ documentId: docId });

    const lines = doc.data.body.content
      .flatMap(item => item.paragraph?.elements || [])
      .map(e => e.textRun?.content?.replace(/\r?\n$/, ''))
      .filter(Boolean);

    res.json({ lines });
  } catch (err) {
    console.error("Google Doc read error:", err.message);
    res.status(500).json({ error: 'Failed to read Google Doc', details: err.message });
  }
});

// DELETE /activities/:name
router.delete('/:name', requireRealStaff, controller.deleteActivity);

router.get('/check-access', requireRealStaff, async (req, res) => {
  const { url } = req.query;
  if (!url) return res.json({ access: true });

  const docId = extractGoogleFileId(url);
  if (!docId) {
    return res.json({ access: false });
  }

  try {
    const auth = await authorize();
    const docs = google.docs({ version: 'v1', auth });
    await docs.documents.get({ documentId: docId });
    res.json({ access: true });
  } catch (err) {
    console.error("Access check failed:", err.message);
    res.json({ access: false });
  }
});

router.get('/:id/source', reader, controller.getActivitySource);
router.put('/:id/source', editor, controller.saveActivitySource);
router.get('/:id/versions', editor, controller.getVersions);
router.get('/:id/versions/:number', editor, controller.getVersionText);
router.post('/:id/versions/:number/restore', editor, controller.restoreVersion);
router.post('/:id/move-groups', editor, controller.moveGroupsToCurrent);
router.put('/:id/edit-lease', editor, controller.acquireActivityEditLease);
router.post('/:id/edit-lease/heartbeat', editor, controller.heartbeatActivityEditLease);
router.delete('/:id/edit-lease', editor, controller.releaseActivityEditLease);
router.get('/:id/remote-status', editor, controller.getRemoteSourceStatus);
router.post('/:id/import-remote', editor, controller.importRemoteSource);
router.post('/:id/sandbox-instance', editor, controller.ensureSandboxInstance);

// GET /activities/:name
router.get('/:id', reader, controller.getActivity);

// POST /activities/:name/launch
router.post('/:name/launch', requireCourseManager((req) => req.body?.courseId), controller.launchActivityInstance);

router.patch('/:id/is-test', editor, controller.setIsTest);



module.exports = router;
