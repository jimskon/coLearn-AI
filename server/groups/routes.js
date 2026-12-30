// server/groups/routes.js
const express = require('express');
const router = express.Router();
const controller = require('./controller');
const requireAuth = require('../middleware/requireAuth');
const {
  requireCourseStaff,
  requireGroupJoin,
  requireRunStaff,
  requireRunMember,
} = require('../middleware/access');

router.use(requireAuth);
const staff = requireCourseStaff();

// Existing route: get one group by activity instance
router.get('/instance/:id', requireRunMember, controller.getGroupsByInstance);

// New live-edit routes
router.get('/:activityId/:courseId/available-students', staff, controller.getAvailableStudents);
router.get('/:activityId/:courseId/active-students', staff, controller.getActiveStudentsInActivity);
router.post('/:activityId/:courseId/smart-add', requireGroupJoin, controller.smartAddStudent);
router.post('/:activityId/:courseId/add-solo', staff, controller.addSoloStudent);

router.post('/:instanceId/add-member', requireRunStaff, controller.addMemberToInstance);
router.delete('/:activityInstanceId/remove/:studentId', requireRunStaff, controller.removeStudentFromGroup);

module.exports = router;
