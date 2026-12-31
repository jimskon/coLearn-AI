// client/src/pages/ViewGroupsPage.jsx
import React, { useEffect, useState } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import {
  Container,
  Card,
  Spinner,
  Alert,
  Button,
  ButtonGroup,
  Badge,
  Modal,
  Row,
  Col,
  Form,
} from 'react-bootstrap';
import { API_BASE_URL } from '../config';
import { useUser } from '../context/UserContext';
import { FaUserCheck, FaLaptop, FaRandom } from 'react-icons/fa';
import { formatUtcToLocal, parseUtcDbDatetime, utcToLocalInputValue } from '../utils/time';
import GroupActivityStrip, { StripKeyButton } from '../components/research/GroupActivityStrip';
import ObservationButtons from '../components/research/ObservationButtons';
import ActivitySummaryModal from '../components/research/ActivitySummaryModal';
import AiModelBar from '../components/AiModelBar';
import useAiModel from '../hooks/useAiModel';
import { usageText } from '../utils/aiUsage';

function progressLabelFromInstanceRow(g) {
  // For assignments, use submitted_at / has_responses rather than the
  // progress_status field (which the group-navigation flow never updates for
  // assignment instances — it stays 'not_started' forever).
  if (g.is_assignment) {
    if (g.submitted_at) return g.submitted_late ? 'Submitted late' : 'Submitted on time';
    if (g.has_responses) return 'In progress';
    return 'Not started';
  }

  const tg = Number(g.total_groups || 0);
  const cg = Number(g.completed_groups || 0);
  const status = String(g.progress_status || '').toLowerCase();

  if (status === 'completed') return 'Activity complete';
  if (g.ended_at) return 'Ended – incomplete';
  if (status === 'not_started') return 'Not started';

  if (tg > 0) return `Question Group ${Math.min(cg + 1, tg)} of ${tg}`;
  return 'In progress';
}

function isCompleteFromInstanceRow(g) {
  if (g.is_assignment) return !!g.submitted_at;

  const tg = Number(g.total_groups ?? 0);
  const cg = Number(g.completed_groups ?? 0);

  // If counters exist, they decide completion
  if (tg > 0) return cg >= tg;

  // Else, DB status decides
  return String(g.progress_status || '').toLowerCase() === 'completed';
}

function getConnectedMembers(group) {
  return (group.members || []).filter((member) => member.connected);
}

function getActiveMember(group) {
  const activeId = group.active_student_id == null ? null : String(group.active_student_id);
  if (!activeId) return null;
  return (group.members || []).find((member) => String(member.student_id) === activeId) || null;
}

function groupProgressItems(group) {
  const completed = Math.max(Number(group.completed_groups || 0), 0);
  const totalGroups = Math.max(Number(group.total_groups || 0), 0);
  const counts = group.group_submit_counts || {};
  const isActivityComplete = String(group.progress_status || '').toLowerCase() === 'completed';

  const countKeys = Object.keys(counts)
    .map((key) => Number(key))
    .filter((value) => Number.isFinite(value) && value > 0);

  const inferredTotal = isActivityComplete ? completed : completed + 1;
  const total = Math.max(totalGroups, inferredTotal, ...countKeys, 0);
  if (total <= 0) return [];

  const activeGroup = isActivityComplete ? 0 : Math.min(completed + 1, total);

  return Array.from({ length: total }, (_, index) => {
    const questionGroup = index + 1;
    const count = Number(counts[String(questionGroup)] || 0);
    const isDone = questionGroup <= completed;
    const isActive = activeGroup > 0 && questionGroup === activeGroup;

    return {
      questionGroup,
      count,
      isDone,
      isActive,
    };
  });
}

function GroupProgressBars({ group }) {
  const items = groupProgressItems(group);
  if (!items.length) return null;

  const maxCount = Math.max(1, ...items.map((item) => item.count));
  const columns = Math.min(items.length, 9);

  return (
    <div className="border-top pt-3 mt-3">
      <div
        className="d-grid align-items-end"
        style={{
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
          columnGap: 8,
          rowGap: 12,
        }}
        aria-label="Question group submission counts"
      >
        {items.map((item) => {
          const height = Math.max(20, Math.round((item.count / maxCount) * 48));
          const background = item.isActive ? '#198754' : item.isDone ? '#0d6efd' : '#ced4da';
          const textColor = item.isDone || item.isActive ? '#fff' : '#212529';

          return (
            <div
              key={item.questionGroup}
              className="d-flex flex-column align-items-center justify-content-end"
              style={{ minWidth: 0 }}
              title={`Question Group ${item.questionGroup}: ${item.count} submissions`}
            >
              <div className="small text-muted mb-1 text-nowrap">Q{item.questionGroup}</div>
              <div
                className="d-flex align-items-center justify-content-center rounded"
                style={{
                  width: '100%',
                  maxWidth: 28,
                  height,
                  background,
                  color: textColor,
                  fontSize: '0.65rem',
                  fontWeight: 700,
                  lineHeight: 1,
                  padding: 0,
                }}
              >
                <span
                  style={{
                    writingMode: 'vertical-rl',
                    transform: 'rotate(180deg)',
                  }}
                >
                  {item.count}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function formatTimerMinutesLabel(remainingMs) {
  if (remainingMs <= 0) return 'Time out';
  const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60000));
  return `${remainingMinutes} min left`;
}

function getGroupTimerState(group, nowMs) {
  const paused = Number(group.section_timer_paused) === 1;
  const durationMinutes = Number(group.section_timer_duration_minutes || 0);
  const startedAt = group.section_timer_started_at
    ? parseUtcDbDatetime(group.section_timer_started_at)
    : null;
  const pausedAt = group.section_timer_paused_at
    ? parseUtcDbDatetime(group.section_timer_paused_at)
    : null;

  // Ended - incomplete: the section clock no longer matters.
  if (group.ended_at && String(group.progress_status || '').toLowerCase() !== 'completed') {
    return { label: 'Ended', bg: 'secondary', text: 'light' };
  }

  if (paused) {
    return { label: 'Paused', bg: 'secondary', text: 'light' };
  }

  if (!startedAt || durationMinutes <= 0) {
    return { label: 'Waiting', bg: 'warning', text: 'dark' };
  }

  const durationMs = durationMinutes * 60 * 1000;
  const effectiveNowMs = paused && pausedAt ? pausedAt.getTime() : nowMs;
  const remainingMs = durationMs - (effectiveNowMs - startedAt.getTime());
  const ratio = durationMs > 0 ? remainingMs / durationMs : 0;

  if (remainingMs <= 0) {
    return { label: 'Time out', bg: 'danger', text: 'light' };
  }

  if (ratio <= 0.2) {
    return { label: formatTimerMinutesLabel(remainingMs), bg: 'warning', text: 'dark' };
  }

  return { label: formatTimerMinutesLabel(remainingMs), bg: 'success', text: 'light' };
}

export default function ViewGroupsPage() {
  const { courseId, activityId } = useParams();
  const location = useLocation();
  const incomingCourseName = location.state && location.state.courseName;
  const navigate = useNavigate();
  const { user } = useUser();

  const [activityTitle, setActivityTitle] = useState('');
  const [activityType, setActivityType] = useState('activity'); // 'test' | 'assignment' | 'activity'
  const [courseName, setCourseName] = useState(incomingCourseName || '');
  const [groups, setGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [clearing, setClearing] = useState(new Set());
  const [deleting, setDeleting] = useState(new Set());
  const [confirmReopen, setConfirmReopen] = useState(null); // { instanceId, label, minutes }
  const [dangerModal, setDangerModal] = useState(null); // { instanceId, label, totalGroups, completedGroups, action: null|'clear'|'delete'|'advance' }
  const [advancing, setAdvancing] = useState(new Set());
  const [showSummary, setShowSummary] = useState(false);

  // Live-edit state
  const [available, setAvailable] = useState([]);
  const [active, setActive] = useState([]);
  const [selectedAdd, setSelectedAdd] = useState('');
  const [selectedRemove, setSelectedRemove] = useState('');
  const [togglingPause, setTogglingPause] = useState(false);
  const [rotationMode, setRotationMode] = useState('submit');
  const [updatingRotationMode, setUpdatingRotationMode] = useState(false);
  const [rotatingGroups, setRotatingGroups] = useState(new Set());

  // Classic view vs Observation view (activity strip and idle timer per group),
  // remembered per browser.
  const VIEW_MODE_KEY = 'colearn.viewGroups.viewMode';
  const [viewMode, setViewMode] = useState(() => {
    try {
      return window.localStorage.getItem(VIEW_MODE_KEY) === 'observation' ? 'observation' : 'classic';
    } catch {
      return 'classic';
    }
  });
  // What the user may do in this class; null until known.
  const [part, setPart] = useState(null);
  const canManage = part?.can_manage !== false; // a TA runs the groups, but does not set them up or delete work
  const canResearch = part?.can_research !== false;
  const isObservationView = viewMode === 'observation' && canResearch;
  const changeViewMode = (mode) => {
    setViewMode(mode);
    try { window.localStorage.setItem(VIEW_MODE_KEY, mode); } catch { /* storage unavailable */ }
  };
  const [liveData, setLiveData] = useState(null);
  const [liveError, setLiveError] = useState('');
  const [liveNowMs, setLiveNowMs] = useState(() => Date.now());
  // Server clock minus this browser's clock, captured at each fetch, so idle
  // timers use the server's notion of now.
  const [liveClockOffset, setLiveClockOffset] = useState(0);
  const [liveRefreshKey, setLiveRefreshKey] = useState(0); // bump to reload now (after a tag)
  const [timerNowMs, setTimerNowMs] = useState(() => Date.now());
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  // Due date editing state (assignment mode)
  const [dueEdit, setDueEdit] = useState(null); // { instanceId, dueAt, reopen, isSubmitted }
  const [savingDue, setSavingDue] = useState(false);
  const [bulkDue, setBulkDue] = useState({ dueAt: '', reopen: false, saving: false });
  const [isDemoClass, setIsDemoClass] = useState(false);
  const [clearingDemoRoster, setClearingDemoRoster] = useState(false);
  const isDemoInstructor = user?.demo_mode === 'instructor';
  // Tests and assignments give each student a private instance — 'add to group' = 'enroll student'
  const isSoloMode = activityType === 'test' || activityType === 'assignment';
  const ai = useAiModel(courseId, activityId, { live: true });

  // Group setup / unassigned-students panel
  const [selectedUnassigned, setSelectedUnassigned] = useState(new Set());
  const [groupSize, setGroupSize] = useState(4);
  const [useRoles, setUseRoles] = useState(true);
  const [cloneFromActivityId, setCloneFromActivityId] = useState('');
  const [courseActivities, setCourseActivities] = useState([]);
  const [pendingGroups, setPendingGroups] = useState([]); // generated/cloned groups awaiting save
  const [savingGroups, setSavingGroups] = useState(false);
  const [selectedGroupInstance, setSelectedGroupInstance] = useState('');

  const saveDueDate = async () => {
    if (!dueEdit || !dueEdit.dueAt) return;
    setSavingDue(true);
    try {
      const dueUtc = new Date(dueEdit.dueAt).toISOString();
      const res = await fetch(
        API_BASE_URL + '/api/activity-instances/' + dueEdit.instanceId + '/assignment-due-at',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ assignmentDueAt: dueUtc, reopen: dueEdit.reopen }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to update due date');
      setDueEdit(null);
      await fetchGroups({ quiet: true });
    } catch (err) {
      alert(err.message || 'Failed to update due date.');
    } finally {
      setSavingDue(false);
    }
  };

  const saveBulkDueDate = async () => {
    if (!bulkDue.dueAt) return;
    setBulkDue(function(p) { return Object.assign({}, p, { saving: true }); });
    try {
      const dueUtc = new Date(bulkDue.dueAt).toISOString();
      // Update all assignment instances for this activity
      const promises = groups.map(function(g) {
        return fetch(
          API_BASE_URL + '/api/activity-instances/' + g.instance_id + '/assignment-due-at',
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ assignmentDueAt: dueUtc, reopen: bulkDue.reopen }),
          }
        );
      });
      await Promise.all(promises);
      // Also the class's date, for students added later.
      await fetch(`${API_BASE_URL}/api/courses/${courseId}/activities/${activityId}/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ due_at: dueUtc }),
      });
      setBulkDue({ dueAt: '', reopen: false, saving: false });
      await fetchGroups({ quiet: true });
    } catch (err) {
      alert(err.message || 'Failed to update due dates.');
      setBulkDue(function(p) { return Object.assign({}, p, { saving: false }); });
    }
  };

  const fetchGroups = async ({ quiet = false } = {}) => {
    if (!quiet) {
      setLoading(true);
      setError('');
    }

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/activity-instances/by-activity/${courseId}/${activityId}`,
        { credentials: 'include' }
      );
      const data = await res.json();

      console.log('[VIEWGROUPS] raw data:', data);
      console.log('[VIEWGROUPS] first row keys:', data?.groups?.[0] && Object.keys(data.groups[0]));

      if (!res.ok) throw new Error(data?.error || 'Request failed');
      if (!Array.isArray(data.groups)) throw new Error('Bad response format: expected { groups: [] }');

      setCourseName(data.courseName || incomingCourseName || '');
      setActivityTitle(data.activityTitle || '');
      if (data.activityType) setActivityType(data.activityType);
      // Tag each row so helper functions can branch on assignment vs other modes
      // without threading activityType as an argument everywhere.
      const taggedGroups = (data.groups || []).map((g) => ({
        ...g,
        is_assignment: data.activityType === 'assignment',
      }));
      setGroups(taggedGroups);
      if (Array.isArray(data.groups) && data.groups.length > 0) {
        setRotationMode(String(data.groups[0].active_rotation_mode || 'submit'));
      }
      setHasLoadedOnce(true);
    } catch (err) {
      console.error('❌ Error loading groups:', err);
      setError(err?.message || 'Could not load groups.');
    } finally {
      if (!quiet) setLoading(false);
    }
  };

  useEffect(() => {
    if (!courseId || !activityId) return;
    fetchGroups({ quiet: false });
    const interval = setInterval(() => {
      fetchGroups({ quiet: true });
    }, 5000);
    return () => clearInterval(interval);
  }, [courseId, activityId]);

  // Observation view: live activity every 10 s; clocks tick every second.
  useEffect(() => {
    if (!isObservationView || !courseId || !activityId) return undefined;
    let cancelled = false;
    const loadLive = async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/research/live/${courseId}/${activityId}`, { credentials: 'include' });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json?.error || 'Could not load activity timelines');
        if (!cancelled) {
          setLiveData(json);
          setLiveError('');
          if (json?.now) setLiveClockOffset(json.now - Date.now());
          setLiveNowMs(Date.now());
        }
      } catch (err) {
        if (!cancelled) setLiveError(err?.message || 'Could not load activity timelines');
      }
    };
    loadLive();
    const poll = setInterval(loadLive, 10000);
    const tick = setInterval(() => setLiveNowMs(Date.now()), 1000);
    return () => {
      cancelled = true;
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [isObservationView, courseId, activityId, liveRefreshKey]);

  const liveByInstance = new Map((liveData?.groups || []).map((g) => [Number(g.instanceId), g]));

  const refreshStudents = async () => {
    try {
      const [a, b] = await Promise.all([
        fetch(`${API_BASE_URL}/api/groups/${activityId}/${courseId}/available-students`, {
          credentials: 'include',
        }).then((r) => r.json()),
        fetch(`${API_BASE_URL}/api/groups/${activityId}/${courseId}/active-students`, {
          credentials: 'include',
        }).then((r) => r.json()),
      ]);
      const avail = a.students || [];
      setAvailable(avail);
      setActive(b.students || []);
      // default: all unassigned students checked
      setSelectedUnassigned(new Set(avail.filter((s) => s.role === 'student').map((s) => s.id)));
    } catch (err) {
      console.error('❌ Error fetching students:', err);
    }
  };

  useEffect(() => {
    if (courseId && activityId) refreshStudents();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courseId, activityId]);

  // For assignments, each student gets their own instance (group of 1)
  useEffect(() => {
    if (activityType === 'assignment') setGroupSize(1);
  }, [activityType]);

  // Load sibling activities for "Clone groups from" dropdown
  useEffect(() => {
    if (!courseId || activityType === 'test') return;
    fetch(`${API_BASE_URL}/api/courses/${courseId}/activities`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d) => setCourseActivities(Array.isArray(d) ? d : []))
      .catch((err) => console.error('Error loading course activities:', err));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courseId, isSoloMode]);

  useEffect(() => {
    let cancelled = false;

    async function fetchCourseInfo() {
      try {
        const res = await fetch(`${API_BASE_URL}/api/courses/${courseId}/info`, {
          credentials: 'include',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || 'Failed to load course info');
        if (!cancelled) {
          setIsDemoClass(Boolean(data?.class_demo_mode));
          setPart(data);
        }
      } catch (err) {
        console.error('❌ Error fetching course info:', err);
      }
    }

    if (courseId) fetchCourseInfo();
    return () => {
      cancelled = true;
    };
  }, [courseId]);

  useEffect(() => {
    const interval = setInterval(() => setTimerNowMs(Date.now()), 30000);
    return () => clearInterval(interval);
  }, []);

  const clearGroupAnswers = async (instanceId) => {
    if (!window.confirm('Clear all saved answers for this group? This cannot be undone.')) return;

    const next = new Set(clearing);
    next.add(instanceId);
    setClearing(next);

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/activity-instances/${instanceId}/responses`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
        }
      );

      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data?.error || 'Failed to clear');

      await fetchGroups();
    } catch (e) {
      console.error('❌ Clear answers failed', e);
      alert(e?.message || 'Failed to clear answers.');
    } finally {
      const n2 = new Set(clearing);
      n2.delete(instanceId);
      setClearing(n2);
    }
  };

  const deleteInstance = async (instanceId) => {
    const confirmed = window.confirm(
      'Delete this activity instance permanently? This removes its members, saved drafts, submissions, scores, and feedback. This cannot be undone.'
    );
    if (!confirmed) return;

    setDeleting((previous) => new Set(previous).add(instanceId));
    try {
      const response = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data?.error || 'Failed to delete the activity instance.');
      await Promise.all([fetchGroups(), refreshStudents()]);
    } catch (err) {
      console.error('Delete activity instance failed:', err);
      alert(err?.message || 'Failed to delete the activity instance.');
    } finally {
      setDeleting((previous) => {
        const next = new Set(previous);
        next.delete(instanceId);
        return next;
      });
    }
  };

  const handleAddToGroup = async () => {
    if (!selectedAdd) return;

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/groups/${activityId}/${courseId}/smart-add`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ studentId: Number(selectedAdd) }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to add student');

      setSelectedAdd('');
      await refreshStudents();
      await fetchGroups();
    } catch (err) {
      console.error('❌ Error adding student:', err);
      alert(err?.message || 'Failed to add student');
    }
  };

  const handleAddAsSoloGroup = async () => {
    if (!selectedAdd) return;

    if (!window.confirm('Create a new group with this student only (group of one)?')) return;

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/groups/${activityId}/${courseId}/add-solo`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ studentId: Number(selectedAdd) }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to create solo group');

      setSelectedAdd('');
      await refreshStudents();
      await fetchGroups();
    } catch (err) {
      console.error('❌ Error creating solo group:', err);
      alert(err?.message || 'Failed to create group of one');
    }
  };

  const handleRemove = async () => {
    if (!selectedRemove) return;

    const [activityInstanceIdStr, studentIdStr] = selectedRemove.split(':');
    const activityInstanceId = Number(activityInstanceIdStr);
    const studentId = Number(studentIdStr);

    if (!activityInstanceId || !studentId) return;
    if (!window.confirm('Remove this student from the activity?')) return;

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/groups/${activityInstanceId}/remove/${studentId}`,
        {
          method: 'DELETE',
          credentials: 'include',
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to remove student');

      setSelectedRemove('');
      await refreshStudents();
      await fetchGroups();
    } catch (err) {
      console.error('❌ Error removing student:', err);
      alert(err?.message || 'Failed to remove student');
    }
  };

  // --- Unassigned students panel helpers ---

  const toggleUnassigned = (id) =>
    setSelectedUnassigned((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  const selectAllUnassigned = () => setSelectedUnassigned(new Set(available.filter((s) => s.role === 'student').map((s) => s.id)));
  const deselectAllUnassigned = () => setSelectedUnassigned(new Set());

  const rolePriority = ['facilitator', 'analyst', 'qc', 'spokesperson'];

  const generateGroupsFromUnassigned = () => {
    const present = available.filter((s) => selectedUnassigned.has(s.id));
    if (present.length === 0) { alert('No students selected.'); return; }

    const shuffled = [...present].sort(() => Math.random() - 0.5);
    const size = Math.min(Math.max(groupSize, 1), 5);

    const rawGroups = [];
    for (let i = 0; i < shuffled.length; i += size) rawGroups.push(shuffled.slice(i, i + size));

    // Merge small tail groups (same logic as GroupSetupPage)
    if (size === 4 && rawGroups.length > 0) {
      const last = rawGroups[rawGroups.length - 1];
      if (last.length === 1 && rawGroups.length >= 3) {
        const merged = rawGroups.splice(-3).flat();
        rawGroups.push(merged.slice(0, 3), merged.slice(3, 6), merged.slice(6));
      } else if (last.length === 2 && rawGroups.length >= 2) {
        const merged = rawGroups.splice(-2).flat();
        rawGroups.push(merged.slice(0, 3), merged.slice(3));
      }
    }
    if (size === 3 && rawGroups.length >= 2) {
      const last = rawGroups[rawGroups.length - 1];
      if (last.length === 1) {
        const one = rawGroups.pop();
        const three = rawGroups.pop();
        const merged = [...three, ...one];
        rawGroups.push(merged.slice(0, 2), merged.slice(2, 4));
      }
    }

    const finalGroups = rawGroups.map((group) => ({
      members: group.map((student, index) => {
        let role = null;
        if (useRoles) {
          if (group.length <= 4) role = rolePriority[index] || null;
          else role = index < 4 ? rolePriority[index] : null;
        }
        return { student_id: student.id, role };
      }),
      _preview: group.map((s) => s.name || s.id),
    }));

    setPendingGroups(finalGroups);
  };

  const handleCloneGroupsForSetup = async () => {
    if (!cloneFromActivityId) return;
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/courses/${courseId}/activities/${cloneFromActivityId}/groups-config`,
        { credentials: 'include' }
      );
      const data = await res.json();
      if (!res.ok) { alert(data.error || 'Failed to load groups'); return; }
      // attach preview names using the available + active lists
      const allStudents = [...available, ...active];
      const withPreview = (data.groups || []).map((g) => ({
        ...g,
        _preview: (g.members || []).map((m) => {
          const s = allStudents.find((x) => x.id === m.student_id);
          return s ? s.name : `Student ${m.student_id}`;
        }),
      }));
      setPendingGroups(withPreview);
    } catch (err) {
      console.error('clone groups failed:', err);
      alert('Failed to clone groups');
    }
  };

  // Reopen a run ended because everyone left (Ended - incomplete).
  const reopenGroup = async (instanceId, minutes) => {
    setAdvancing((s) => new Set(s).add(instanceId));
    try {
      const res = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/reopen-ended`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ minutes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { alert(data.error || 'Failed to reopen'); return; }
      await fetchGroups();
    } catch (err) {
      console.error('reopen failed:', err);
      alert('Failed to reopen the activity');
    } finally {
      setAdvancing((s) => { const n = new Set(s); n.delete(instanceId); return n; });
    }
  };

  const forceAdvanceGroup = async (instanceId) => {
    setAdvancing((s) => new Set(s).add(instanceId));
    try {
      const res = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/force-advance`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok) { alert(data.error || 'Failed to advance'); return; }
      await fetchGroups();
    } catch (err) {
      console.error('force-advance failed:', err);
      alert('Failed to advance question group');
    } finally {
      setAdvancing((s) => { const n = new Set(s); n.delete(instanceId); return n; });
    }
  };

  const handleSavePendingGroups = async () => {
    if (!pendingGroups.length) return;
    setSavingGroups(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/activity-instances/setup-groups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          activityId: Number(activityId),
          courseId: Number(courseId),
          groups: pendingGroups.map(({ _preview, ...g }) => g),
        }),
      });
      const data = await res.json();
      if (!res.ok) { alert(data.error || 'Failed to save groups'); return; }
      setPendingGroups([]);
      await Promise.all([refreshStudents(), fetchGroups()]);
    } catch (err) {
      console.error('save groups failed:', err);
      alert('Failed to save groups');
    } finally {
      setSavingGroups(false);
    }
  };

  const handleAddSelectedToGroup = async (instanceId) => {
    if (!instanceId || selectedUnassigned.size === 0) return;
    const ids = [...selectedUnassigned];
    try {
      await Promise.all(ids.map((studentId) =>
        fetch(`${API_BASE_URL}/api/groups/${instanceId}/add-member`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ studentId }),
        })
      ));
      await Promise.all([refreshStudents(), fetchGroups()]);
    } catch (err) {
      console.error('add to group failed:', err);
      alert('Failed to add students to group');
    }
  };

  // --- End unassigned students panel helpers ---

  const anyStudentsActive = groups.some((group) =>
    (group.members || []).some((member) => member.connected)
  );
  const timerPaused = groups.some((group) => Number(group.section_timer_paused) === 1);

  let timerButtonVariant = 'warning';
  let timerButtonLabel = 'Waiting';
  if (timerPaused) {
    timerButtonVariant = 'danger';
    timerButtonLabel = 'Paused';
  } else if (anyStudentsActive) {
    timerButtonVariant = 'success';
    timerButtonLabel = 'Running';
  }

  const handleTogglePause = async () => {
    setTogglingPause(true);
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/activity-instances/by-activity/${courseId}/${activityId}/timer-pause`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ paused: !timerPaused }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to update timer pause state');
      await fetchGroups();
    } catch (err) {
      console.error('❌ Error toggling timer pause:', err);
      alert(err?.message || 'Failed to update timer pause state');
    } finally {
      setTogglingPause(false);
    }
  };

  const handleSetRotationMode = async (mode) => {
    if (!mode || mode === rotationMode) return;
    setUpdatingRotationMode(true);
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/activity-instances/by-activity/${courseId}/${activityId}/active-rotation-mode`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ mode }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to update active rotation mode');
      setRotationMode(data?.mode || mode);
      await fetchGroups();
    } catch (err) {
      console.error('❌ Error updating active rotation mode:', err);
      alert(err?.message || 'Failed to update active rotation mode');
    } finally {
      setUpdatingRotationMode(false);
    }
  };

  const handleRotateActiveMember = async (group) => {
    const connectedMembers = getConnectedMembers(group);
    if (connectedMembers.length < 2) return;

    const currentActive = getActiveMember(group) || connectedMembers[0];
    const currentStudentId = Number(currentActive?.student_id);
    if (!Number.isFinite(currentStudentId) || currentStudentId <= 0) return;

    const instanceId = Number(group.instance_id);
    if (!instanceId) return;

    setRotatingGroups((prev) => {
      const next = new Set(prev);
      next.add(instanceId);
      return next;
    });

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/activity-instances/${instanceId}/rotate-active-student`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ currentStudentId }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'Failed to rotate active student');
      await fetchGroups({ quiet: true });
    } catch (err) {
      console.error('❌ Error rotating active student:', err);
      alert(err?.message || 'Failed to rotate active student.');
    } finally {
      setRotatingGroups((prev) => {
        const next = new Set(prev);
        next.delete(instanceId);
        return next;
      });
    }
  };

  const handleClearDemoRoster = async () => {
    if (!window.confirm('Clear all students, groups, and saved work for this demo activity? This cannot be undone.')) {
      return;
    }

    setClearingDemoRoster(true);
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/activity-instances/by-activity/${courseId}/${activityId}/demo-roster`,
        {
          method: 'DELETE',
          credentials: 'include',
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || 'Failed to clear demo roster');
      }

      setSelectedAdd('');
      setSelectedRemove('');
      await Promise.all([refreshStudents(), fetchGroups()]);
    } catch (err) {
      console.error('❌ Error clearing demo roster:', err);
      alert(err?.message || 'Failed to clear demo roster');
    } finally {
      setClearingDemoRoster(false);
    }
  };

  return (
    <Container className="mt-4">
      <div
        className="sticky-top mb-4"
        style={{
          top: '70px',
          zIndex: 1020,
          background: '#fff',
          borderBottom: '1px solid #dee2e6',
          boxShadow: '0 1px 0 rgba(0,0,0,0.04)',
        }}
      >
        <div className="d-flex align-items-center justify-content-between gap-3 py-3 flex-wrap">
          <div>
            <h2 className="mb-1">
              {activityTitle ? `Activity: ${activityTitle}` : 'Groups for Activity'}
            </h2>
            {courseName && <div className="text-muted">{courseName}</div>}
          </div>
          <div className="d-flex align-items-center gap-2 flex-wrap">
            {canResearch && <ButtonGroup size="sm" aria-label="View">
              <Button
                variant={isObservationView ? 'outline-secondary' : 'secondary'}
                onClick={() => changeViewMode('classic')}
              >
                Classic
              </Button>
              <Button
                variant={isObservationView ? 'secondary' : 'outline-secondary'}
                onClick={() => changeViewMode('observation')}
                title="Activity strip and idle timer for each group"
              >
                Observation
              </Button>
            </ButtonGroup>}
            {!isSoloMode && canResearch && (
              <Button
                variant="outline-primary"
                onClick={() => setShowSummary(true)}
                title="Time, submits, and outcomes per question and group, with an AI review"
              >
                Summary
              </Button>
            )}
            <Button
              variant={timerButtonVariant}
              onClick={handleTogglePause}
              disabled={togglingPause}
            >
              {togglingPause ? 'Updating…' : timerButtonLabel}
            </Button>
          </div>
        </div>

        {ai.data ? (
          <div className="pb-3">
            <AiModelBar ai={ai} graded={isSoloMode} showUsage />
          </div>
        ) : null}

        {isDemoClass && canManage && (
          <div className="pb-3">
            <Button
              variant="outline-danger"
              onClick={handleClearDemoRoster}
              disabled={clearingDemoRoster || isDemoInstructor}
              title={isDemoInstructor ? 'Disabled in instructor demo mode' : undefined}
            >
              {clearingDemoRoster ? 'Clearing Demo…' : 'Clear Demo Students & Groups'}
            </Button>
          </div>
        )}

      </div>

      {loading && !hasLoadedOnce ? (
        <Spinner animation="border" />
      ) : error ? (
        <Alert variant="danger">{error}</Alert>
      ) : groups.length === 0 ? (
        <Alert variant="info">No groups available.</Alert>
      ) : (
        <>
          {isDemoInstructor ? (
            <Alert variant="info" className="mb-3">
              Demo instructor mode: roster and rotation controls are visible but disabled. Use <strong>View Activity</strong> to open the group activity.
            </Alert>
          ) : null}
          {/* ── Assignment mode: compact table ── */}
          {activityType === 'assignment' && (
            <div className="table-responsive mb-4">
              <table className="table table-sm table-hover align-middle">
                <thead className="table-light">
                  <tr>
                    <th>Student</th>
                    <th>Status</th>
                    <th>Score</th>
                    <th>Due</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {/* One student per row, listed by email address (A to Z). */}
                  {[...groups]
                    .sort((a, b) =>
                      String(a.members?.[0]?.email || '').localeCompare(
                        String(b.members?.[0]?.email || ''), undefined, { sensitivity: 'base' }))
                    .map((group) => {
                    const isComplete = isCompleteFromInstanceRow(group);
                    const instanceId = Number(group.instance_id);
                    const student = (group.members || [])[0];
                    const label = progressLabelFromInstanceRow(group);
                    const isGraded = !!group.graded_at;
                    const isReviewed = !!group.review_complete;
                    const earned = group.points_earned != null ? Number(group.points_earned) : null;
                    const possible = group.points_possible != null ? Number(group.points_possible) : null;
                    const hasScore = Number.isFinite(earned) && Number.isFinite(possible);
                    const scorePercent = hasScore && possible > 0 ? Math.round((earned / possible) * 100) : null;
                    const statusVariant =
                      isComplete
                        ? group.submitted_late ? 'text-warning-emphasis' : 'text-success'
                        : group.has_responses ? 'text-primary' : 'text-muted';

                    return (
                      <tr key={group.instance_id}>
                        <td>
                          <div className="fw-semibold">{student?.name || '—'}</div>
                          {!isDemoClass && student?.email && (
                            <div className="small text-muted">{student.email}</div>
                          )}
                        </td>
                        <td>
                          <span className={statusVariant}>{label}</span>
                          {isReviewed ? (
                            <Badge bg="primary" className="ms-1">Reviewed</Badge>
                          ) : isGraded ? (
                            <Badge bg="info" className="ms-1">Graded</Badge>
                          ) : null}
                        </td>
                        <td>
                          {hasScore ? (
                            <span className="fw-semibold">{earned}/{possible}</span>
                          ) : null}
                          {scorePercent !== null ? (
                            <span className="text-muted small ms-1">({scorePercent}%)</span>
                          ) : null}
                        </td>
                        <td>
                          {dueEdit && dueEdit.instanceId === group.instance_id ? (
                            <div style={{ minWidth: 220 }}>
                              <Form.Control
                                type="datetime-local"
                                size="sm"
                                className="mb-1"
                                value={dueEdit.dueAt}
                                onChange={(e) => setDueEdit((p) => ({ ...p, dueAt: e.target.value }))}
                              />
                              {dueEdit.isSubmitted && (
                                <Form.Check
                                  type="checkbox"
                                  label="Reopen"
                                  checked={dueEdit.reopen}
                                  onChange={(e) => setDueEdit((p) => ({ ...p, reopen: e.target.checked }))}
                                  className="mb-1 small"
                                />
                              )}
                              <div className="d-flex gap-1">
                                <Button size="sm" variant="primary" onClick={saveDueDate} disabled={savingDue}>
                                  {savingDue ? 'Saving…' : 'Save'}
                                </Button>
                                <Button size="sm" variant="secondary" onClick={() => setDueEdit(null)} disabled={savingDue}>
                                  Cancel
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <div className="d-flex align-items-center gap-1">
                              <span className="small">
                                {group.assignment_due_at ? formatUtcToLocal(group.assignment_due_at) : '—'}
                              </span>
                              {!isDemoInstructor && canManage && (
                                <Button
                                  size="sm" variant="outline-secondary" className="py-0 px-1"
                                  title="Edit due date"
                                  onClick={() => setDueEdit({
                                    instanceId: group.instance_id,
                                    dueAt: utcToLocalInputValue(group.assignment_due_at),
                                    reopen: false,
                                    isSubmitted: !!group.submitted_at,
                                  })}
                                >✏️</Button>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="text-end">
                          <div className="d-flex gap-1 justify-content-end flex-wrap">
                            <Button
                              variant="primary" size="sm"
                              onClick={() => navigate(`/run/${group.instance_id}`, { state: { courseName } })}
                            >
                              {isComplete ? 'Review' : 'View'}
                            </Button>
                            {!isDemoInstructor && canManage && (
                              <Button
                                variant="outline-danger" size="sm"
                                title="Danger zone"
                                onClick={() => {
                                  const lbl = student?.name || 'Student';
                                  setDangerModal({ instanceId: group.instance_id, label: lbl, totalGroups: group.total_groups, completedGroups: group.completed_groups, action: null });
                                }}
                              >⚠️</Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* ── Activity / test mode: card grid ── */}
          {activityType !== 'assignment' && isObservationView && (
            <>
              {liveError ? <Alert variant="warning" className="py-2">{liveError}</Alert> : null}
              {liveData && liveData.slicesAvailable === false ? (
                <Alert variant="info" className="py-2">
                  Activity recording is not set up on this server yet (database migration 025).
                  Submits are shown; activity blocks will appear once it is.
                </Alert>
              ) : null}
              {liveData && liveData.observationsAvailable === false ? (
                <Alert variant="info" className="py-2">
                  Observation tags are not set up on this server yet (database migration 026).
                </Alert>
              ) : null}
              <div className="small text-muted mb-2">
                Tap a tag to record what a group is doing. The <strong>i</strong> button on each group explains the colors and tags.
              </div>
            </>
          )}
          {activityType !== 'assignment' && (
          <Row>
          {groups.map((group) => {
            const isComplete = isCompleteFromInstanceRow(group);
            const instanceId = Number(group.instance_id);
            const live = liveByInstance.get(instanceId);
            // A finished run's clocks stop at the group's last input (submit or
            // typing), not at the close: auto-end comes 15+ minutes later.
            const stopAt = (isComplete || !!group.ended_at) && live?.lastActivityAt != null
              ? live.lastActivityAt
              : null;
            const timerState = getGroupTimerState(
              group,
              stopAt != null ? Math.min(timerNowMs, stopAt - liveClockOffset) : timerNowMs
            );
            const connectedMembers = getConnectedMembers(group);
            const activeMember = getActiveMember(group);
            const isEnded = !!group.ended_at && !isComplete;
            const canRotateActive = !isComplete && !isEnded && connectedMembers.length > 1;
            const memberList = (
              <ul className={isObservationView ? 'small ps-3 mb-0' : undefined}>
                {(group.members || []).map((m, i) => (
                  <li key={i}>
                    {m.name}
                    {!isDemoClass && m.email ? (
                      <>
                        {' '}
                        <span className="text-muted">&lt;{m.email}&gt;</span>
                      </>
                    ) : null}
                    {group.active_student_id === m.student_id && (
                      <FaUserCheck title="Active student" className="text-success ms-1" />
                    )}
                    {m.connected && <FaLaptop title="Connected" className="text-info ms-1" />}
                    {m.role && <span className="ms-2 text-muted">({m.role})</span>}
                  </li>
                ))}
              </ul>
            );

            return (
              <Col lg={isObservationView ? 6 : 4} md={isObservationView ? 12 : 6} sm={12} key={group.instance_id}>
                <Card className="mb-3">
                  <Card.Header className="d-flex justify-content-between align-items-center flex-wrap">
                    <div>
                      Group {group.group_number} —{' '}
                      <strong className="ms-2">{progressLabelFromInstanceRow(group)}</strong>
                    </div>

                    <div className="d-flex gap-2 mt-2 mt-sm-0 flex-wrap align-items-center">
                      <Badge bg={timerState.bg} text={timerState.text}>
                        {timerState.label}
                      </Badge>
                      {isObservationView ? <StripKeyButton /> : null}
                      {isEnded ? (
                        <Button
                          variant="outline-success"
                          size="sm"
                          disabled={advancing.has(instanceId)}
                          onClick={() => setConfirmReopen({ instanceId, label: `Group ${group.group_number}`, minutes: '30' })}
                          title="Everyone left for 15+ minutes before finishing, so this run was ended. Reopen lets the group continue."
                        >
                          {advancing.has(instanceId) ? 'Reopening…' : 'Reopen'}
                        </Button>
                      ) : null}
                      {canRotateActive ? (
                        <Button
                          variant="outline-secondary"
                          size="sm"
                          disabled={rotatingGroups.has(instanceId)}
                          onClick={() => handleRotateActiveMember(group)}
                          title={
                            activeMember
                              ? `Pass active control from ${activeMember.name} to another connected member`
                              : 'Pass active control to another connected member'
                          }
                        >
                          {rotatingGroups.has(instanceId) ? 'Rotating…' : (
                            <>
                              <FaRandom className="me-1" />
                              Rotate active
                            </>
                          )}
                        </Button>
                      ) : null}
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => navigate(`/run/${group.instance_id}`, { state: { courseName } })}
                      >
                        {isComplete ? 'Review Activity' : 'View Activity'}
                      </Button>

                      {!isDemoInstructor && (canManage || (!isSoloMode && !isComplete)) ? (
                        <Button
                          variant="outline-danger"
                          size="sm"
                          title="Danger zone: clear answers or delete instance"
                          onClick={() => {
                            const label = isSoloMode
                              ? ((group.members || [])[0]?.name || 'Student')
                              : 'Group ' + group.group_number;
                            setDangerModal({ instanceId: group.instance_id, label, totalGroups: group.total_groups, completedGroups: group.completed_groups, action: null });
                          }}
                        >
                          ⚠️
                        </Button>
                      ) : null}
                    </div>
                  </Card.Header>

                  <Card.Body>
                    {isObservationView ? (
                      <div className="d-flex gap-3 align-items-start mb-2">
                        <div className="flex-grow-1" style={{ minWidth: 0 }}>
                          <GroupActivityStrip
                            live={live}
                            now={stopAt != null ? Math.min(liveNowMs + liveClockOffset, stopAt) : liveNowMs + liveClockOffset}
                            sliceSeconds={liveData?.sliceSeconds || 10}
                            finished={isComplete || isEnded}
                            finishedLabel={isEnded ? 'ended – incomplete' : 'finished'}
                          />
                          <div className="mt-2">{memberList}</div>
                        </div>
                        <ObservationButtons
                          instanceId={instanceId}
                          hasCode={!!liveByInstance.get(instanceId)?.currentGroupHasCode}
                          now={liveNowMs}
                          onTagged={() => setLiveRefreshKey((k) => k + 1)}
                        />
                      </div>
                    ) : memberList}
                    {activityType === 'assignment' && (
                      <div className="small mb-2">
                        {dueEdit && dueEdit.instanceId === group.instance_id ? (
                          <div>
                            <Form.Control
                              type="datetime-local"
                              size="sm"
                              className="mb-1"
                              value={dueEdit.dueAt}
                              onChange={function(e) { setDueEdit(function(p) { return Object.assign({}, p, { dueAt: e.target.value }); }); }}
                            />
                            {dueEdit.isSubmitted && (
                              <Form.Check
                                type="checkbox"
                                label="Reopen for resubmission"
                                checked={dueEdit.reopen}
                                onChange={function(e) { setDueEdit(function(p) { return Object.assign({}, p, { reopen: e.target.checked }); }); }}
                                className="mb-1"
                              />
                            )}
                            <div className="d-flex gap-1">
                              <Button size="sm" variant="primary" onClick={saveDueDate} disabled={savingDue}>
                                {savingDue ? 'Saving…' : 'Save'}
                              </Button>
                              <Button size="sm" variant="secondary" onClick={function() { setDueEdit(null); }} disabled={savingDue}>
                                Cancel
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <div className="d-flex align-items-center gap-2">
                            <span>
                              <strong>Due:</strong>{' '}
                              {group.assignment_due_at ? formatUtcToLocal(group.assignment_due_at) : 'No due date'}
                            </span>
                            {!isDemoInstructor && (
                              <Button
                                size="sm"
                                variant="outline-secondary"
                                className="py-0 px-1"
                                title="Edit due date"
                                onClick={function() {
                                  setDueEdit({
                                    instanceId: group.instance_id,
                                    dueAt: utcToLocalInputValue(group.assignment_due_at),
                                    reopen: false,
                                    isSubmitted: !!group.submitted_at,
                                  });
                                }}
                              >
                                ✏️
                              </Button>
                            )}
                            {group.submitted_at ? (
                              <span className={group.submitted_late ? 'text-warning-emphasis' : 'text-success'}>
                                {group.submitted_late ? '· Submitted late' : '· Submitted on time'}
                              </span>
                            ) : null}
                          </div>
                        )}
                      </div>
                    )}
                    {activityType !== 'assignment' && <GroupProgressBars group={group} />}
                    {ai.data?.usage?.runs?.[instanceId] ? (
                      <div className="small text-muted mt-2">AI: {usageText(ai.data.usage.runs[instanceId])}</div>
                    ) : null}
                  </Card.Body>
                </Card>
              </Col>
            );
          })}
          </Row>
          )}
        </>
      )}

      {/* ======= GROUP MANAGEMENT CARD ======= */}
      <Card className="my-4">
        <Card.Body className="d-flex flex-column gap-3">

          {/* Active-student rotation (group activities only) */}
          {!isSoloMode && (
            <div className="d-flex align-items-center justify-content-between gap-3 flex-wrap">
              <div>
                <div className="fw-semibold">Active-student rotation</div>
                <div className="small text-muted">
                  Choose whether the active student changes on every submit or only when the group advances to the next question group.
                </div>
              </div>
              {isDemoInstructor ? (
                <div className="small text-muted">Instructor demo mode: controls are shown but disabled.</div>
              ) : null}
              <ButtonGroup>
                <Button
                  variant={rotationMode === 'submit' ? 'primary' : 'outline-primary'}
                  disabled={updatingRotationMode || isDemoInstructor}
                  onClick={() => handleSetRotationMode('submit')}
                >
                  Submit
                </Button>
                <Button
                  variant={rotationMode === 'group' ? 'primary' : 'outline-primary'}
                  disabled={updatingRotationMode || isDemoInstructor}
                  onClick={() => handleSetRotationMode('group')}
                >
                  Q Group
                </Button>
              </ButtonGroup>
            </div>
          )}

          {/* Remove student */}
          <div className="d-flex gap-3 align-items-center flex-wrap">
            <Form.Select
              value={selectedRemove}
              onChange={(e) => setSelectedRemove(e.target.value)}
              style={{ maxWidth: 380 }}
              disabled={timerPaused || isDemoInstructor}
            >
              <option value="">Remove student from group...</option>
              {active.map((s) => {
                const grp = groups.find((g) => g.instance_id === s.activity_instance_id);
                const started = grp && grp.progress_status !== 'not_started';
                return (
                  <option
                    key={`${s.activity_instance_id}:${s.id}`}
                    value={started ? '' : `${s.activity_instance_id}:${s.id}`}
                    disabled={started}
                  >
                    {isSoloMode ? s.name : `G${s.group_number} -- ${s.name}`}
                    {s.role ? ` (${s.role})` : ''}
                    {started ? ' (group started)' : ''}
                  </option>
                );
              })}
            </Form.Select>
            <Button
              variant="danger"
              onClick={handleRemove}
              disabled={!selectedRemove || timerPaused || isDemoInstructor}
            >
              Remove
            </Button>
          </div>

        </Card.Body>
      </Card>

      {/* ======= UNASSIGNED STUDENTS PANEL ======= */}
      {activityType !== 'test' && !isDemoInstructor && (canManage || groups.length > 0) && (
        <Card className="my-4">
          <Card.Header className="fw-semibold">
            Unassigned Students {available.length > 0 && <Badge bg="secondary" className="ms-1">{available.length}</Badge>}
          </Card.Header>
          <Card.Body>
            {available.length === 0 ? (
              <div className="text-muted">All enrolled students are assigned to a group.</div>
            ) : (
              <>
                {/* Checkbox list */}
                <div className="d-flex gap-2 mb-2">
                  <Button size="sm" variant="outline-secondary" onClick={selectAllUnassigned}>Select All</Button>
                  <Button size="sm" variant="outline-secondary" onClick={deselectAllUnassigned}>Deselect All</Button>
                </div>
                <div className="mb-3" style={{ columns: '3 160px', gap: '0.5rem' }}>
                  {available.map((s) => (
                    <div key={s.id} className="mb-1">
                      <Form.Check
                        type="checkbox"
                        id={`unassigned-${s.id}`}
                        label={s.name || s.email || `Student ${s.id}`}
                        checked={selectedUnassigned.has(s.id)}
                        onChange={() => toggleUnassigned(s.id)}
                      />
                    </div>
                  ))}
                </div>

                {/* Add selected to an existing group, or create solo groups */}
                <div className="d-flex gap-2 align-items-center flex-wrap mb-3">
                  {groups.length > 0 && (
                    <>
                      <Form.Select
                        value={selectedGroupInstance}
                        onChange={(e) => setSelectedGroupInstance(e.target.value)}
                        style={{ maxWidth: 180 }}
                        disabled={selectedUnassigned.size === 0}
                      >
                        <option value="">Pick group...</option>
                        {groups.map((g) => (
                          <option
                            key={g.instance_id}
                            value={g.progress_status !== 'not_started' ? '' : g.instance_id}
                            disabled={g.progress_status !== 'not_started'}
                          >
                            Group {g.group_number}
                            {g.progress_status !== 'not_started' ? ' (started)' : ''}
                          </option>
                        ))}
                      </Form.Select>
                      <Button
                        variant="primary"
                        disabled={!selectedGroupInstance || selectedUnassigned.size === 0}
                        onClick={() => {
                          handleAddSelectedToGroup(selectedGroupInstance);
                          setSelectedGroupInstance('');
                        }}
                      >
                        Add to Group
                      </Button>
                      <span className="text-muted small">or</span>
                    </>
                  )}
                  <Button
                    variant="outline-primary"
                    disabled={selectedUnassigned.size === 0}
                    onClick={async () => {
                      const ids = [...selectedUnassigned];
                      for (const studentId of ids) {
                        await fetch(`${API_BASE_URL}/api/groups/${activityId}/${courseId}/add-solo`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          credentials: 'include',
                          body: JSON.stringify({ studentId }),
                        });
                      }
                      await Promise.all([refreshStudents(), fetchGroups()]);
                    }}
                  >
                    Add as Solo Groups
                  </Button>
                  <span className="small text-muted">
                    ({selectedUnassigned.size} selected)
                  </span>
                </div>

                {/* Generate new groups */}
                {canManage && <div className="d-flex gap-2 align-items-center flex-wrap mb-2">
                  {activityType !== 'assignment' && (
                    <Form.Select
                      value={groupSize}
                      onChange={(e) => setGroupSize(Number(e.target.value))}
                      style={{ maxWidth: 120 }}
                    >
                      {[2, 3, 4, 5].map((n) => (
                        <option key={n} value={n}>Size {n}</option>
                      ))}
                    </Form.Select>
                  )}
                  {activityType !== 'assignment' && (
                    <Form.Check
                      type="checkbox"
                      id="use-roles-check"
                      label="Assign roles"
                      checked={useRoles}
                      onChange={(e) => setUseRoles(e.target.checked)}
                      className="mb-0"
                    />
                  )}
                  <Button variant="outline-primary" onClick={generateGroupsFromUnassigned}>
                    {activityType === 'assignment' ? 'Enroll Selected Students' : 'Randomly Generate Groups'}
                  </Button>
                </div>}

                {/* Clone groups from another activity */}
                {canManage && courseActivities.filter((a) => a.has_groups && Number(a.activity_id) !== Number(activityId)).length > 0 && (
                  <div className="d-flex gap-2 align-items-center flex-wrap mb-2">
                    <Form.Select
                      value={cloneFromActivityId}
                      onChange={(e) => setCloneFromActivityId(e.target.value)}
                      style={{ maxWidth: 280 }}
                    >
                      <option value="">Clone groups from activity...</option>
                      {courseActivities
                        .filter((a) => a.has_groups && Number(a.activity_id) !== Number(activityId))
                        .map((a) => (
                          <option key={a.activity_id} value={a.activity_id}>
                            {a.title || a.activity_name || `Activity ${a.activity_id}`}
                          </option>
                        ))}
                    </Form.Select>
                    <Button
                      variant="outline-secondary"
                      disabled={!cloneFromActivityId}
                      onClick={handleCloneGroupsForSetup}
                    >
                      Clone
                    </Button>
                  </div>
                )}

                {/* Pending groups preview */}
                {pendingGroups.length > 0 && (
                  <div className="mt-3">
                    <div className="fw-semibold mb-2">Preview -- {pendingGroups.length} new group{pendingGroups.length !== 1 ? 's' : ''}:</div>
                    <div className="d-flex flex-wrap gap-2 mb-3">
                      {pendingGroups.map((g, idx) => (
                        <div key={idx} className="border rounded p-2 small" style={{ minWidth: 140 }}>
                          <div className="fw-semibold mb-1">Group {idx + 1}</div>
                          <ul className="mb-0 ps-3">
                            {(g._preview || g.members || []).map((item, i) => (
                              <li key={i}>{typeof item === 'string' ? item : `Student ${item.student_id}`}</li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                    <div className="d-flex gap-2">
                      <Button variant="success" onClick={handleSavePendingGroups} disabled={savingGroups}>
                        {savingGroups ? 'Saving...' : 'Save Groups'}
                      </Button>
                      <Button variant="outline-secondary" onClick={() => setPendingGroups([])} disabled={savingGroups}>
                        Discard
                      </Button>
                    </div>
                  </div>
                )}
              </>
            )}
          </Card.Body>
        </Card>
      )}

      {activityType === 'assignment' && !isDemoInstructor && canManage && (
        <Card className="my-4">
          <Card.Body>
            <div className="fw-semibold mb-2">Change Due Date for All Students</div>
            <div className="small text-muted mb-3">
              Sets the same due date on every student instance, overriding any individual dates.
            </div>
            <Form.Group className="mb-2">
              <Form.Label className="small">New due date (your local time)</Form.Label>
              <Form.Control
                type="datetime-local"
                value={bulkDue.dueAt}
                onChange={function(e) { setBulkDue(function(p) { return Object.assign({}, p, { dueAt: e.target.value }); }); }}
                disabled={bulkDue.saving}
              />
            </Form.Group>
            <Form.Check
              type="checkbox"
              label="Reopen submitted students for resubmission (clears their submission & grading, keeps answers)"
              checked={bulkDue.reopen}
              onChange={function(e) { setBulkDue(function(p) { return Object.assign({}, p, { reopen: e.target.checked }); }); }}
              className="mb-3 small"
              disabled={bulkDue.saving}
            />
            <Button
              variant="primary"
              disabled={!bulkDue.dueAt || bulkDue.saving}
              onClick={saveBulkDueDate}
            >
              {bulkDue.saving ? 'Updating…' : 'Update All'}
            </Button>
          </Card.Body>
        </Card>
      )}
      <ActivitySummaryModal
        show={showSummary}
        onHide={() => setShowSummary(false)}
        courseId={courseId}
        activityId={activityId}
        groups={groups}
        onOpenGroup={(instanceId) => navigate(`/run/${instanceId}`, { state: { courseName } })}
      />

      <Modal show={!!confirmReopen} onHide={() => setConfirmReopen(null)} centered>
        <Modal.Header closeButton>
          <Modal.Title>Reopen activity</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <p>Reopen <strong>{confirmReopen?.label}</strong>? The group can answer and submit again.</p>
          <Form.Group>
            <Form.Label>Keep it open for (minutes)</Form.Label>
            <Form.Control
              type="number"
              min={1}
              max={10080}
              step={1}
              value={confirmReopen?.minutes ?? ''}
              onChange={(e) => setConfirmReopen((p) => ({ ...p, minutes: e.target.value }))}
            />
            <Form.Text className="text-muted">
              It will not be ended before this time is up. After that it ends as usual
              once everyone has been away for 15 minutes.
            </Form.Text>
          </Form.Group>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setConfirmReopen(null)}>Cancel</Button>
          <Button
            variant="success"
            disabled={!(Number.isInteger(Number(confirmReopen?.minutes)) && Number(confirmReopen?.minutes) >= 1 && Number(confirmReopen?.minutes) <= 10080)}
            onClick={() => { const { instanceId: id, minutes } = confirmReopen; setConfirmReopen(null); reopenGroup(id, Number(minutes)); }}
          >
            Reopen
          </Button>
        </Modal.Footer>
      </Modal>
      {/* Danger zone modal */}
      <Modal show={!!dangerModal} onHide={() => setDangerModal(null)} centered>
        <Modal.Header closeButton>
          <Modal.Title>Danger zone</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <p className="mb-3">
            <strong>{dangerModal && dangerModal.label}</strong>
          </p>
          {dangerModal && dangerModal.action === 'clear' ? (
            <div className="alert alert-danger">
              <strong>Are you sure?</strong> This will permanently delete all answers for{' '}
              <strong>{dangerModal.label}</strong>. This cannot be undone.
              <div className="d-flex gap-2 mt-3">
                <Button
                  variant="danger"
                  disabled={clearing.has(dangerModal.instanceId)}
                  onClick={() => {
                    clearGroupAnswers(dangerModal.instanceId);
                    setDangerModal(null);
                  }}
                >
                  {clearing.has(dangerModal && dangerModal.instanceId) ? 'Clearing…' : 'Yes, clear all answers'}
                </Button>
                <Button variant="secondary" onClick={() => setDangerModal(function(p) { return Object.assign({}, p, { action: null }); })}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : dangerModal && dangerModal.action === 'delete' ? (
            <div className="alert alert-danger">
              <strong>Are you sure?</strong> This will permanently delete the instance and all data for{' '}
              <strong>{dangerModal.label}</strong>. This cannot be undone.
              <div className="d-flex gap-2 mt-3">
                <Button
                  variant="danger"
                  disabled={deleting.has(dangerModal.instanceId)}
                  onClick={() => {
                    deleteInstance(Number(dangerModal.instanceId));
                    setDangerModal(null);
                  }}
                >
                  {deleting.has(dangerModal && dangerModal.instanceId) ? 'Deleting…' : 'Yes, delete instance'}
                </Button>
                <Button variant="secondary" onClick={() => setDangerModal(function(p) { return Object.assign({}, p, { action: null }); })}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : dangerModal && dangerModal.action === 'advance' ? (
            <div className="alert alert-warning">
              <strong>Are you sure?</strong> This will immediately move{' '}
              <strong>{dangerModal && dangerModal.label}</strong> to the next question group,
              even if they have not submitted their current answers.
              Students on the activity page will advance automatically.
              <div className="d-flex gap-2 mt-3">
                <Button
                  variant="warning"
                  disabled={advancing.has(dangerModal && dangerModal.instanceId)}
                  onClick={() => {
                    forceAdvanceGroup(dangerModal.instanceId);
                    setDangerModal(null);
                  }}
                >
                  {advancing.has(dangerModal && dangerModal.instanceId) ? 'Advancing...' : 'Yes, advance now'}
                </Button>
                <Button variant="secondary" onClick={() => setDangerModal(function(p) { return Object.assign({}, p, { action: null }); })}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div className="d-flex flex-column gap-2">
              {canManage && <Button
                variant="outline-danger"
                onClick={() => setDangerModal(function(p) { return Object.assign({}, p, { action: 'clear' }); })}
              >
                Clear Answers
              </Button>}
              {dangerModal && !(dangerModal.totalGroups > 0 && dangerModal.completedGroups >= dangerModal.totalGroups) && (
                <Button
                  variant="outline-warning"
                  onClick={() => setDangerModal(function(p) { return Object.assign({}, p, { action: 'advance' }); })}
                >
                  Force Advance to Next Question Group
                </Button>
              )}
              {canManage && <Button
                variant="danger"
                onClick={() => setDangerModal(function(p) { return Object.assign({}, p, { action: 'delete' }); })}
              >
                Delete Instance
              </Button>}
            </div>
          )}
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setDangerModal(null)}>
            Close
          </Button>
        </Modal.Footer>
      </Modal>

    </Container>
  );
}
