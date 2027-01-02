const express = require("express");
const router = express.Router();
const controller = require("./controller");
const overview = require("./overview");
const testStudent = require("./testStudent");
const schedule = require("./schedule");
const staffing = require("./staff");
const requireAuth = require("../middleware/requireAuth");
const {
  requireRealStaff,
  requireSelf,
  requireCourseManager,
  requireCourseStaff,
  requireCourseMember,
} = require("../middleware/access");

// Every course route needs a signed-in user. Routes without a further check
// return only the caller's own courses or do their own checks.
router.use(requireAuth);

const manager = requireCourseManager();
const staff = requireCourseStaff();
const member = requireCourseMember();

// 🔹 User-specific enrollments MUST come before generic "/:courseId/..." routes
router.get("/user/:userId/enrollments", requireSelf((req) => req.params.userId), controller.getUserEnrollments);

// The classes the signed-in user teaches or has joined (class picker)
router.get("/mine", overview.getMyCourses);

// Get all courses
router.get("/", controller.getAllCourses);

// Create a new course
router.post("/", requireRealStaff, controller.createCourse);

// Enroll in course by code
router.post("/enroll-by-code", requireSelf((req) => req.body?.userId), controller.enrollByCode);

// Get the signed-in user's own enrollments (the course id is not used)
router.get("/:courseId/enrollments", controller.getCourseEnrollments);

// Resolve a public course/activity link to the signed-in student's own run.
router.get("/:courseId/activities/:activityId/launch", controller.resolveStudentActivityLaunch);

// 🔹 NEW: Clone groups config from another activity in the SAME course
router.get(
  "/:courseId/activities/:sourceActivityId/groups-config",
  manager,
  controller.getGroupsConfigForActivity
);

// One class with its activities, as the signed-in user sees them (class page)
router.get("/:courseId/overview", member, overview.getCourseOverview);

// View as student: open an activity as the class's test student, or start over
router.post("/:courseId/activities/:activityId/try", member, testStudent.tryActivity);
router.delete("/:courseId/test-work", member, testStudent.clearTestWork);

// Get activities for a course
router.get("/:courseId/activities", member, controller.getCourseActivities);

// 🔹 NEW: Get test results for a course
router.get("/:courseId/test-results", staff, controller.getCourseTestResults);

// 🔹 NEW: Get HW/assignment results for a course
router.get("/:courseId/hw-results", staff, controller.getCourseHWResults);

// Get students for a course
router.get("/:courseId/students", staff, controller.getStudentsForCourse);

// Add students (single or bulk) by name/email
router.post("/:courseId/students", manager, requireRealStaff, controller.addStudentsToCourse);

// Who teaches the class, and who helps
router.get("/:courseId/staff", staff, staffing.listStaff);
router.post("/:courseId/staff", manager, requireRealStaff, staffing.addStaff);
router.put("/:courseId/staff/:userId", manager, requireRealStaff, staffing.changeStaff);
router.delete("/:courseId/staff/:userId", manager, requireRealStaff, staffing.removeStaff);

// Get course info (used in ManageCourseStudentsPage)
router.get("/:courseId/info", member, controller.getCourseInfo);

// Get course progress (used in ManageCoursesPage) — regular activities only
router.get("/:courseId/progress", staff, controller.getCourseProgress);

// Unenroll a student from a course
router.delete("/:courseId/unenroll/:studentId", manager, requireRealStaff, controller.unenrollStudentFromCourse);

// Edit a course (not its instructor or class)
router.put("/:id", manager, requireRealStaff, controller.updateCourse);

// Delete a course
router.delete("/:id", requireRealStaff, controller.deleteCourse);

// The class's schedule: units, order, visibility, dates and time limits
router.put("/:courseId/activities/:activityId/hidden", manager, schedule.setHidden);
router.get("/:courseId/activities/:activityId/settings", staff, schedule.getItem);
router.put("/:courseId/activities/:activityId/settings", manager, requireRealStaff, schedule.updateItem);
router.put("/:courseId/item-order", manager, requireRealStaff, schedule.orderItems);
router.post("/:courseId/units", manager, requireRealStaff, schedule.addUnit);
router.put("/:courseId/units", manager, requireRealStaff, schedule.orderUnits);
router.put("/:courseId/units/:unitId", manager, requireRealStaff, schedule.renameUnit);
router.delete("/:courseId/units/:unitId", manager, requireRealStaff, schedule.deleteUnit);

module.exports = router;
