// server/activity_instances/routes.js
const express = require('express');
const router = express.Router();
const controller = require('./controller');
const requireAuth = require('../middleware/requireAuth');
const {
  requireActivityEditor,
  requireCourseManager,
  requireCourseStaff,
  requireCourseMember,
  requireRunManager,
  requireRunStaff,
  requireRunMember,
} = require('../middleware/access');

router.use(requireAuth);
const courseManager = requireCourseManager();
const courseStaff = requireCourseStaff();
const courseManagerInBody = requireCourseManager((req) => req.body?.courseId);

// Clear ALL answers for a group (activity instance)
router.delete('/:instanceId/responses', requireRunManager, controller.clearResponsesForInstance);
// Permanently remove an instance and its members, drafts, responses, and feedback.
router.delete('/:instanceId', requireRunManager, controller.deleteActivityInstance);

// ✅ Create a new activity instance
router.post('/', courseManagerInBody, controller.createActivityInstance);

// ✅ Create multiple group-based instances
router.post('/setup-groups', courseManagerInBody, controller.setupMultipleGroupInstances);
router.post('/:instanceId/verify-access-code', requireRunMember, controller.verifyAccessCode);
router.post('/by-activity/:courseId/:activityId/demo-instance', requireCourseMember(), controller.ensureDemoInstance);
router.post('/by-activity/:activityId/sandbox-instance', requireActivityEditor(), controller.ensureActivitySandboxInstance);

// ✅ Reopen a timed test window for this instance
router.post('/:instanceId/reopen', requireRunManager, controller.reopenInstance);
router.patch('/:instanceId/assignment-due-at', requireRunManager, controller.updateAssignmentDueAt);

// ✅ Regrade this test instance using stored answers
//router.post('/:instanceId/regrade', controller.regradeTestInstance);

router.post('/:instanceId/test-settings', requireRunManager, controller.updateTestSettings);

// ✅ Submit a test for this instance
router.post('/:instanceId/submit-test', requireRunMember, controller.submitTest);   
// First focus loss warns; a second loss instructs the browser to submit.
router.post('/:instanceId/focus-loss', requireRunMember, controller.recordTestFocusLoss);
// Assignment labs use the same scoring pipeline, but keep a distinct public
// endpoint so callers do not need to represent a lab as a test.
router.post('/:instanceId/submit-assignment', requireRunMember, controller.submitTest);

// Practice tests: clear the student's attempt so they can take it again
router.post('/:instanceId/practice-reset', requireRunMember, controller.resetPracticeAttempt);

// ✅ Get activity instance details
router.get('/:id', requireRunMember, controller.getActivityInstanceById);
// Whether the caller helps teach the run's class, which their account's role does not tell.
router.get('/:id/my-role', requireRunMember, (req, res) => res.json({ role: req.user.course_role || null }));

// ✅ Get parsed lines from activity sheet
router.get('/:instanceId/preview-doc', requireRunMember, controller.getParsedActivityDoc);

// ✅ Get students enrolled in the course for the activity instance
router.get('/:id/enrolled-students', requireRunStaff, controller.getEnrolledStudents);

// ✅ Record student heartbeat for presence
router.post('/:instanceId/heartbeat', requireRunMember, controller.recordHeartbeat);

// Page is closing or reloading (navigator.sendBeacon)
router.post('/:instanceId/leave', requireRunMember, controller.recordLeave);

// Content-free activity signals for the research timeline (code runs, Local Sandbox)
router.post('/:instanceId/activity', requireRunMember, controller.recordClientActivity);

// ✅ Get active student for an activity instance (auto-assign if none)
router.get('/:instanceId/active-student', requireRunMember, controller.getActiveStudent);

// ✅ Rotate to next active student
router.post('/:instanceId/rotate-active-student', requireRunStaff, controller.rotateActiveStudent);
router.post('/:instanceId/force-advance', requireRunStaff, controller.forceAdvanceQuestionGroup);
// Not '/reopen': that path is the timed-test reopen above, which Express
// matched first, so this handler was never reached.
router.post('/:instanceId/reopen-ended', requireRunStaff, controller.reopenEndedInstance);

// ✅ Submit group answers for a question group
router.post('/:instanceId/submit-group', requireRunMember, controller.submitGroupResponses);

// ✅ Get full submit history for an activity instance
router.get('/:instanceId/responses/history', requireRunMember, controller.getInstanceResponseHistory);

// ✅ Get all saved responses for a specific group in an instance
router.get('/:instanceId/responses', requireRunMember, controller.getInstanceResponses);

// ✅ Get student group members in an activity instance
router.get('/:instanceId/groups', requireRunMember, controller.getInstanceGroups);

// ✅ List all activity_instances for a given course + activity
router.get('/by-activity/:courseId/:activityId', courseStaff, controller.getInstancesForActivityInCourse);
router.delete('/by-activity/:courseId/:activityId/demo-roster', courseManager, controller.clearDemoActivityRoster);
router.post('/by-activity/:courseId/:activityId/timer-pause', courseStaff, controller.setTimerPauseForActivity);
router.post('/by-activity/:courseId/:activityId/active-rotation-mode', courseStaff, controller.setActiveRotationModeForActivity);

// ✅ Refresh total_groups by parsing the linked Google Doc
router.get('/:instanceId/refresh-groups', requireRunMember, controller.refreshTotalGroups);

router.post('/:instanceId/recompute-test-totals', requireRunStaff, controller.recomputeTestTotals);
router.post('/:instanceId/mark-reviewed', requireRunStaff, controller.markTestReviewed);



module.exports = router;
