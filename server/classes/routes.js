const express = require('express');
const router = express.Router();
const requireAuth = require('../middleware/requireAuth');
const { requireClassAdmin, requireClassEditor, requireSelf } = require('../middleware/access');
const classController = require('./controller');


// Get all classes. Open without a login because the upgrade script uses it as
// its health check; only staff get more than the id and name of each class.
router.get('/', classController.getAllClasses);

// Everything below needs a signed-in user.
router.use(requireAuth);
const editor = requireClassEditor();

// Create a new class
router.post('/', requireClassAdmin, classController.createClass);

// Enrollment related
router.get('/user/:userId/enrollments', requireSelf((req) => req.params.userId), classController.getUserEnrollments);
router.post('/enroll-by-code', requireSelf((req) => req.body?.userId), classController.enrollByCode);

// Update a class
router.put('/:id', requireClassAdmin, classController.updateClass);

// Delete a class
router.delete('/:id', requireClassAdmin, classController.deleteClass);

// ✅ Activities for a class
router.get('/:id/activities', editor, classController.getActivitiesByClass);
router.post('/:id/activities', editor, classController.createActivityForClass);
router.post('/:id/activities/import-google-export', editor, classController.importGoogleExportMapping);
router.post('/:id/activities/replace-bundle', editor, classController.replaceActivitiesBundle);
router.post('/:id/creator-draft', editor, classController.createCreatorDraft);
router.post('/:id/creator-draft/:activityId/revise-question', editor, classController.reviseCreatorQuestion);
router.get('/:id/creator-draft/:activityId/question-names', editor, classController.getUsedQuestionNames);
router.put('/:id/activities/:activityName', editor, classController.updateActivityForClass);
router.delete('/:classId/activities/:activityId', editor, classController.deleteActivityFromClass);

// ✅ NEW: Get single class info
router.get('/:id', editor, classController.getClassById);

// ✅ NEW: Import activities from a folder
router.post('/:id/import-folder', editor, classController.importFolderActivities);
router.post('/:id/import-google', editor, classController.importGoogleActivities);


module.exports = router;
