// src/routes/App.jsx
import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation, useParams } from 'react-router-dom';
import LoginPage from '../pages/LoginPage';
import RegisterPage from '../pages/RegisterPage';
import DashboardPage from '../pages/DashboardPage';
import NavBar from '../components/NavBar';
import AppFooter from '../components/AppFooter';
import NewVersion from '../components/NewVersion';
import { UserProvider, useUser } from '../context/UserContext';
import ManageActivitiesPage from '../pages/ManageActivitiesPage';
import ManageClassesPage from '../pages/ManageClassesPage';
import ActivityPreview from '../pages/ActivityPreview';
import AdminUsersPage from '../pages/AdminUsersPage';
import AuditLogPage from '../pages/AuditLogPage';
import StatisticsPage from '../pages/StatisticsPage';
import ResearchLayout from '../pages/research/ResearchLayout';
import {
  OverviewPage as ResearchOverviewPage,
  ParticipationPage as ResearchParticipationPage,
  AiGatingPage as ResearchAiGatingPage,
  RevisionPage as ResearchRevisionPage,
  TimePage as ResearchTimePage,
  GroupSizePage as ResearchGroupSizePage,
  QuestionTypePage as ResearchQuestionTypePage,
  OverTimePage as ResearchOverTimePage,
  InterventionsPage as ResearchInterventionsPage,
  ExportsPage as ResearchExportsPage,
} from '../pages/research/ResearchPages';
import ManageCoursesPage from '../pages/ManageCoursesPage';
import CourseActivitiesPage from '../pages/CourseActivitiesPage';
import RunActivityPage from '../pages/RunActivityPage';
import GroupSetupPage from '../pages/GroupSetupPage';
import ViewGroupsPage from '../pages/ViewGroupsPage';
import CreatorWorkbenchPage from '../pages/CreatorWorkbenchPage';
import VerifyPage from '../pages/VerifyPage';
import ForgotPasswordPage from '../pages/ForgotPasswordPage';
import ResetPasswordPage from '../pages/ResetPasswordPage';
import ManageCourseStudentsPage from '../pages/ManageCourseStudentsPage';
import ManageCourseProgressPage from '../pages/ManageCourseProgressPage';
import ManageCourseTestsPage from '../pages/ManageCourseTestsPage';
import ManageCourseHWPage from '../pages/ManageCourseHWPage'; // 👈 NEW
import DemoLandingPage from '../pages/DemoLandingPage';
import DemoPathPage from '../pages/DemoPathPage';
import DemoInfoRequestsAdminPage from '../pages/DemoInfoRequestsAdminPage';
import InfoPage from '../pages/InfoPage';
import ViewTestsPage from '../pages/ViewTestsPage';
import TestSetupPage from '../pages/TestSetupPage';
import ActivityLaunchPage from '../pages/ActivityLaunchPage';
import ClassPickerPage from '../pages/classes/ClassPickerPage';
import ClassPage from '../pages/classes/ClassPage';
import StudentViewBar from '../components/StudentViewBar';

function DemoShortcutRedirect({ to }) {
  const { demoPath = '' } = useParams();
  const target = to || `/demo/aied2026/${encodeURIComponent(demoPath)}`;
  return <Navigate to={target} replace />;
}

function DemoRouteEntry() {
  const { demoCode = '' } = useParams();
  const normalizedDemoCode = String(demoCode || '').trim().toLowerCase();

  if (normalizedDemoCode === 'aied2026') {
    return <DemoLandingPage />;
  }

  return <DemoLandingPage autoStartStudent />;
}

function AppRoutes() {
  const { user } = useUser();
  const location = useLocation();
  const isRunActivityPage = location.pathname.startsWith("/run/");
  const isClassPage = /^\/classes(\/|$)/.test(location.pathname); // these have their own header

  const [roleLabel, setRoleLabel] = React.useState("");
  const [statusText, setStatusText] = React.useState("");
  const [groupMembers, setGroupMembers] = React.useState([]);
  const [activeStudentId, setActiveStudentId] = React.useState(null);

  return (
    <>
      {!isClassPage && <NavBar
        bgColor="dark"
        fixed={true}
        roleLabel={isRunActivityPage ? roleLabel : ""}
        statusText={isRunActivityPage ? statusText : ""}
        groupMembers={isRunActivityPage ? groupMembers : []}
        activeStudentId={isRunActivityPage ? activeStudentId : null}
      />}
      <NewVersion />
      <StudentViewBar />

      <Routes>
        <Route path="/" element={<LoginPage />} />
        <Route path="/info" element={<InfoPage />} />
        <Route path="/aied2026" element={<DemoShortcutRedirect to="/demo/aied2026" />} />
        <Route path="/aied2026/info" element={<DemoShortcutRedirect to="/info" />} />
        <Route path="/aied2026/admin/info-requests" element={<DemoShortcutRedirect to="/demo/aied2026/admin/info-requests" />} />
        <Route path="/aied2026/:demoPath" element={<DemoShortcutRedirect />} />
        <Route path="/demo/:demoCode" element={<DemoRouteEntry />} />
        <Route path="/demo/:demoCode/admin/info-requests" element={<DemoInfoRequestsAdminPage />} />
        <Route path="/demo/:demoCode/:demoPath" element={<DemoPathPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/classes" element={<ClassPickerPage />} />
        <Route path="/classes/:courseId/:tab?/:part?" element={<ClassPage />} />
        <Route path="/dashboard" element={<DashboardPage user={user} />} />
        <Route path="/manage-classes" element={<ManageClassesPage />} />
        <Route path="/manage-courses" element={<ManageCoursesPage />} />
        <Route path="/class/:id" element={<ManageActivitiesPage />} />
        <Route path="/preview/:activityId" element={<ActivityPreview />} />
        <Route path="/admin/users" element={<AdminUsersPage />} />
        <Route path="/admin/logs" element={<AuditLogPage />} />
        <Route path="/admin/statistics" element={<StatisticsPage />} />
        <Route path="/research" element={<ResearchLayout />}>
          <Route index element={<ResearchOverviewPage />} />
          <Route path="participation" element={<ResearchParticipationPage />} />
          <Route path="ai-gating" element={<ResearchAiGatingPage />} />
          <Route path="revision" element={<ResearchRevisionPage />} />
          <Route path="time" element={<ResearchTimePage />} />
          <Route path="group-size" element={<ResearchGroupSizePage />} />
          <Route path="question-type" element={<ResearchQuestionTypePage />} />
          <Route path="over-time" element={<ResearchOverTimePage />} />
          <Route path="interventions" element={<ResearchInterventionsPage />} />
          <Route path="exports" element={<ResearchExportsPage />} />
        </Route>
        <Route path="/courses/:courseId/activities" element={<CourseActivitiesPage />} />
        <Route path="/launch/:courseId/:activityId" element={<ActivityLaunchPage />} />
        <Route
          path="/run/:instanceId"
          element={
            <RunActivityPage
              setRoleLabel={setRoleLabel}
              setStatusText={setStatusText}
              groupMembers={groupMembers}
              setGroupMembers={setGroupMembers}
              activeStudentId={activeStudentId}
              setActiveStudentId={setActiveStudentId}
            />
          }
        />
        <Route path="/setup-groups/:courseId/:activityId" element={<GroupSetupPage />} />
        <Route path="/view-groups/:courseId/:activityId" element={<ViewGroupsPage />} />
        <Route path="/view-tests/:courseId/:activityId" element={<ViewTestsPage />} />
        <Route path="/test-setup/:courseId/:activityId" element={<TestSetupPage />} />

        <Route path="/editor/:activityId" element={<CreatorWorkbenchPage />} />
        <Route path="/class/:classId/create" element={<CreatorWorkbenchPage />} />
        <Route path="/creator/:activityId" element={<CreatorWorkbenchPage />} />
        <Route path="/verify" element={<VerifyPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/courses/:courseId/students" element={<ManageCourseStudentsPage />} />
        <Route path="/courses/:courseId/progress" element={<ManageCourseProgressPage />} />
        <Route path="/courses/:courseId/tests" element={<ManageCourseTestsPage />} />
        <Route path="/courses/:courseId/hw" element={<ManageCourseHWPage />} />
      </Routes>

      <AppFooter />
    </>
  );
}

export default function App() {
  return (
    <Router>
      <UserProvider>
        <AppRoutes />
      </UserProvider>
    </Router>
  );
}
