const express = require('express');
const router = express.Router();
const controller = require('./controller');
const requireAuth = require('../middleware/requireAuth');
const { requireRunMember, requireRunMemberInBody } = require('../middleware/access');

// Answers belong to a run: its group and its instructors may read and write
// them, and students may write only as themselves.
router.use(requireAuth);
router.post('*', requireRunMemberInBody);

// ---- POST routes ----

// Draft text response (single field)
router.post('/', controller.createResponse);

// Back-compat for the unified RunActivity draft editor path.
router.post('/draft', controller.saveDraftResponse);
router.post('/draft-bulk', controller.bulkSaveResponses);

// Draft code response (with AI feedback)
router.post('/code', controller.createOrUpdateCodeResponse);

// Bulk draft save (main student typing path)
router.post('/bulk-save', controller.bulkSaveResponses);

// Feedback persistence (currently stubbed)
router.post('/save-feedback', controller.saveFeedback);

// Mark activity instance complete
router.post('/mark-complete', controller.markActivityInstanceComplete);

// ---- GET routes ----

// Group merged view
router.get('/:instanceId/group', requireRunMember, controller.getGroupResponses);

// Instance latest view
router.get('/:instanceId', requireRunMember, controller.getResponsesByInstanceId);

module.exports = router;
