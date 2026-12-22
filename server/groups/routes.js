// server/groups/routes.js
const express = require('express');
const router = express.Router();
const controller = require('./controller');
const requireAuth = require('../middleware/requireAuth');
const {
  requireCourseManager,
  requireGroupJoin,
  requireRunManager,
  requireRunMember,
} = require('../middleware/access');

router.use(requireAuth);
const manager = requireCourseManager();

// Existing route: get one group by activity instance
router.get('/instance/:id', requireRunMember, controller.getGroupsByInstance);

// New live-edit routes
router.get('/:activityId/:courseId/available-students', manager, controller.getAvailableStudents);
router.get('/:activityId/:courseId/active-students', manager, controller.getActiveStudentsInActivity);
router.post('/:activityId/:courseId/smart-add', requireGroupJoin, controller.smartAddStudent);
router.post('/:activityId/:courseId/add-solo', manager, controller.addSoloStudent);

router.post('/:instanceId/add-member', requireRunManager, controller.addMemberToInstance);
router.delete('/:activityInstanceId/remove/:studentId', requireRunManager, controller.removeStudentFromGroup);

module.exports = router;
