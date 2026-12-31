import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { Alert, Spinner } from 'react-bootstrap';
import { useUser } from '../../context/UserContext';
import { API_BASE_URL } from '../../config';
import { rememberClass, runsClass, WORK_TABS } from '../../utils/classPages';
import { parseUtcDbDatetime } from '../../utils/time';
import ManageCourseStudentsPage from '../ManageCourseStudentsPage';
import ManageCourseProgressPage from '../ManageCourseProgressPage';
import ManageCourseTestsPage from '../ManageCourseTestsPage';
import ManageCourseHWPage from '../ManageCourseHWPage';
import ClassHeader from './ClassHeader';
import ClassSchedule from './ClassSchedule';
import ClassSettings from './ClassSettings';
import StaffClass from './StaffClass';
import StudentClass from './StudentClass';

const STUDENT_TABS = [
  ...WORK_TABS,
  { id: 'grades', label: 'Grades' },
];
const STAFF_TABS = [
  ...WORK_TABS,
  { id: 'schedule', label: 'Schedule' },
  { id: 'people', label: 'People' },
  { id: 'results', label: 'Results' },
  { id: 'settings', label: 'Settings' },
];
const MANAGER_TABS = ['schedule', 'settings']; // not for TAs
const RESULTS = [
  { id: 'groups', label: 'Group activities', Page: ManageCourseProgressPage },
  { id: 'tests', label: 'Quiz/Test', Page: ManageCourseTestsPage },
  { id: 'assignments', label: 'Assignments', Page: ManageCourseHWPage },
];

async function api(path, options) {
  const res = await fetch(`${API_BASE_URL}/api${path}`, { credentials: 'include', ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}
const MAX_WAIT_MS = 24 * 3600 * 1000;
const send = (method, body) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body || {}),
});

function Results({ courseId, part, canResearch }) {
  const chosen = RESULTS.find((r) => r.id === part) || RESULTS[0];
  return (
    <>
      <nav className="cp-pills" aria-label="Results">
        {RESULTS.map((r) => (
          <Link
            key={r.id}
            to={`/classes/${courseId}/results/${r.id}`}
            className={r.id === chosen.id ? 'cp-btn cp-btn-main' : 'cp-btn'}
            aria-current={r.id === chosen.id ? 'page' : undefined}
          >
            {r.label}
          </Link>
        ))}
        {canResearch && (
          <Link to={`/research?courses=${courseId}`} className="cp-btn" title="Research statistics for this class">Research</Link>
        )}
      </nav>
      <div className="cp-embedded"><chosen.Page key={chosen.id} embedded /></div>
    </>
  );
}

/** One class: the same page for students and instructors, with different tabs and actions. */
export default function ClassPage() {
  const { courseId, tab: tabParam = 'activities', part } = useParams();
  const { user, loading: userLoading } = useUser();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [data, setData] = useState(null);
  const [courses, setCourses] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [saving, setSaving] = useState(false);
  const wanted = useRef(courseId);
  wanted.current = courseId;
  const userId = user?.id;

  const load = useCallback(async () => {
    try {
      const fresh = await api(`/courses/${courseId}/overview`);
      if (wanted.current !== courseId) return; // another class was picked meanwhile
      setData(fresh);
      setError('');
      rememberClass(userId, fresh.course);
    } catch (err) {
      if (wanted.current !== courseId) return;
      if (err.status === 401) navigate(`/?next=${encodeURIComponent(`/classes/${courseId}`)}`, { replace: true });
      else if (err.status === 403 || err.status === 404) { setData(null); setError('This class does not exist, or you are not in it.'); }
      else setError('This class could not be loaded. Reload the page to try again.');
    }
  }, [courseId, navigate, userId]);

  useEffect(() => {
    if (userLoading) return undefined;
    if (!userId) {
      navigate(`/?next=${encodeURIComponent(`/classes/${courseId}`)}`, { replace: true });
      return undefined;
    }
    load();
    // Students wait here for an activity to open: look again when they return to the page.
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [courseId, load, navigate, userId, userLoading]);

  // A student who waits on this page gets the button when the activity opens.
  useEffect(() => {
    if (data?.course.my_role !== 'student') return undefined;
    const waits = data.activities.map((a) => (a.opens_at ? parseUtcDbDatetime(a.opens_at) - Date.now() : 0)).filter((ms) => ms > 0);
    if (!waits.length || Math.min(...waits) > MAX_WAIT_MS) return undefined;
    const timer = setTimeout(load, Math.min(...waits) + 1000);
    return () => clearTimeout(timer);
  }, [data, load]);

  useEffect(() => {
    if (!userId) return;
    api('/courses/mine').then(setCourses).catch(() => {}); // the switcher then lists only this class
  }, [userId, courseId]);

  useEffect(() => { setNotice(''); }, [pathname]);

  const current = data && String(data.course.id) === String(courseId) ? data : null;
  const course = current?.course;
  const staff = runsClass(course);
  const toReview = staff ? course.to_review : 0;
  const tabs = !course ? [] : staff
    ? STAFF_TABS.filter((t) => course.can_manage || !MANAGER_TABS.includes(t.id)).map((t) => (t.id === 'results' && toReview ? { ...t, badge: toReview } : t))
    : STUDENT_TABS;
  const tab = tabs.some((t) => t.id === tabParam) ? tabParam : 'activities';
  const canAuthor = ['root', 'creator'].includes(user?.role) && !user?.demo_mode;

  const run = async (activity, work) => {
    setBusyId(activity.activity_id);
    setNotice('');
    try {
      await work();
    } catch (err) {
      setNotice(err.message || 'That did not work. Try again.');
    } finally {
      setBusyId(null);
    }
  };

  const open = (activity, how) => run(activity, async () => {
    const ids = `${courseId}/${activity.activity_id}`;
    let instanceId = activity.instance_id;
    if (how === 'demo') {
      instanceId = (await api(`/activity-instances/by-activity/${ids}/demo-instance`, { method: 'POST' })).instanceId;
    } else if (how === 'try') {
      instanceId = (await api(`/courses/${courseId}/activities/${activity.activity_id}/try`, { method: 'POST' })).instanceId;
    } else if (how === 'join') {
      instanceId = (await api(`/groups/${activity.activity_id}/${courseId}/smart-add`, send('POST', { studentId: userId }))).activityInstanceId;
    }
    if (!instanceId) throw new Error('This activity could not be opened.');
    navigate(`/run/${instanceId}`, { state: { courseName: course.name } });
  });

  const hide = (activity) => run(activity, async () => {
    const hidden = !activity.hidden;
    await api(`/courses/${courseId}/activities/${activity.activity_id}/hidden`, send('PUT', { hidden }));
    setData((d) => ({
      ...d,
      activities: d.activities.map((a) => (a.activity_id === activity.activity_id ? { ...a, hidden } : a)),
    }));
  });

  /** Saves a change to the schedule and shows the result. False when it was refused. */
  const saveSchedule = async (method, path, body) => {
    setSaving(true);
    setNotice('');
    try {
      await api(`/courses/${courseId}${path}`, send(method, body));
      await load();
      return true;
    } catch (err) {
      setNotice(err.message || 'That was not saved. Try again.');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const copyLink = async (activity) => {
    const url = `${window.location.origin}/launch/${courseId}/${activity.activity_id}`;
    try {
      await navigator.clipboard.writeText(url);
      setNotice(`Copied the student link for “${activity.title}”.`);
    } catch {
      window.prompt('Copy this student link:', url);
    }
  };

  const content = () => {
    if (!staff) return <StudentClass course={course} activities={current.activities} units={current.units} tab={tab} onOpen={open} busyId={busyId} />;
    if (tab === 'schedule') {
      return (
        <ClassSchedule
          key={courseId}
          units={current.units}
          activities={current.activities}
          canEdit={!user?.demo_mode}
          save={saveSchedule}
          busy={saving}
        />
      );
    }
    if (tab === 'people') return <div className="cp-embedded"><ManageCourseStudentsPage key={courseId} embedded /></div>;
    if (tab === 'results') return <Results key={courseId} courseId={courseId} part={part} canResearch={course.can_research} />;
    if (tab === 'settings') return <ClassSettings key={courseId} course={course} onSaved={load} />;
    return (
      <StaffClass
        key={tab}
        course={course}
        activities={current.activities}
        units={current.units}
        tab={tab}
        canAuthor={canAuthor}
        onOpen={open}
        onHide={hide}
        onCopyLink={copyLink}
        busyId={busyId}
      />
    );
  };

  return (
    <div className="cp-page">
      <ClassHeader course={course} courses={courses} tabs={tabs} tab={tab} />
      <div className="cp-wide">
        {error && (
          <Alert variant="danger" className="mt-4">{error} <Link to="/classes">All your classes</Link></Alert>
        )}
        {notice && <Alert variant="info" className="cp-notice mt-4 mb-0" dismissible onClose={() => setNotice('')}>{notice}</Alert>}
        {!current && !error && <Spinner animation="border" className="mt-4" role="status" aria-label="Loading the class" />}
        {current && <div className="cp-body">{content()}</div>}
      </div>
    </div>
  );
}
