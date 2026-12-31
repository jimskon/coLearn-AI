import React, { useEffect, useState } from 'react';
import { useParams, useLocation, useNavigate } from 'react-router-dom';
import { API_BASE_URL } from '../config';
import { formatUtcToLocal, utcToLocalInputValue } from '../utils/time';
import { Container, Table, Spinner, Alert, Button, Badge, Modal, Form } from 'react-bootstrap';


export default function ViewTestsPage() {
  const { courseId, activityId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();

  const incomingCourseName = location.state && location.state.courseName;

  const [activityTitle, setActivityTitle] = useState('');
  const [courseName, setCourseName] = useState(incomingCourseName || '');
  const [tests, setTests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [clearing, setClearing] = useState(new Set());
  const [deleting, setDeleting] = useState(new Set());
  const [reviewing, setReviewing] = useState(new Set());
  const [accessCode, setAccessCode] = useState(null);
  const [codeVisible, setCodeVisible] = useState(false);

  const [editing, setEditing] = useState(null); // { instanceId, startAtLocal, durationMinutes }
  const [savingEdit, setSavingEdit] = useState(false);

  // Reopen modal state
  const [reopenModal, setReopenModal] = useState(null); // { instanceId, isSubmitted, reopenUntil }
  const [savingReopen, setSavingReopen] = useState(false);

  // Danger zone modal state
  const [dangerModal, setDangerModal] = useState(null); // { instanceId, studentLabel, action: null|'clear'|'delete' }

  // Reset: delete every attempt so the test can be set up again
  const [resetOpen, setResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);

  // A TA sees and grades the tests, but does not change their times or delete them.
  const [canManage, setCanManage] = useState(false);
  useEffect(() => {
    let stale = false;
    fetch(`${API_BASE_URL}/api/courses/${courseId}/info`, { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : {}))
      .then((info) => { if (!stale) setCanManage(info.can_manage === true); })
      .catch((err) => console.error('Could not load the class:', err));
    return () => { stale = true; };
  }, [courseId]);



  const toLocalInputValue = (utcString) => {
    if (!utcString) return '';
    const d = new Date(utcString);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const fetchTests = async () => {
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/activity-instances/by-activity/${courseId}/${activityId}`, { credentials: 'include' }
      );
      const data = await res.json();
      console.log('RAW group[0]:', data.groups?.[0]);
console.log('submitted_at raw:', data.groups?.[0]?.submitted_at);
console.log('test_start_at raw:', data.groups?.[0]?.test_start_at);

      if (!Array.isArray(data.groups)) throw new Error('Bad response format');

      setCourseName(data.courseName || incomingCourseName || '');
      setActivityTitle(data.activityTitle || '');
      setTests(data.groups);
      // Access code is the same for all instances in this run; grab from first one that has it.
      const codeInst = data.groups.find((g) => g.test_access_code);
      setAccessCode(codeInst?.test_access_code || null);
    } catch (err) {
      console.error('❌ Error loading tests:', err);
      setError('Could not load tests.');
    } finally {
      setLoading(false);
    }
  };

  const openEdit = (t) => {
    setEditing({
      instanceId: t.instance_id,
      startAtLocal: t.test_start_at ? utcToLocalInputValue(t.test_start_at) : '',
      durationMinutes: t.test_duration_minutes ?? 30,
    });
  };

  const saveEdit = async () => {
    if (!editing) return;

    // Basic validation
    const minutes = Number(editing.durationMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      alert('Duration must be a positive number of minutes.');
      return;
    }
    if (!editing.startAtLocal) {
      alert('Please choose a start date/time.');
      return;
    }

    setSavingEdit(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/activity-instances/${editing.instanceId}/test-settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          testStartAt: new Date(editing.startAtLocal).toISOString(),
          testDurationMinutes: Number(editing.durationMinutes),
        }),

      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to update test settings');

      setEditing(null);
      await fetchTests();
    } catch (err) {
      console.error('❌ Save test settings failed:', err);
      alert(err.message || 'Failed to save test settings.');
    } finally {
      setSavingEdit(false);
    }
  };


  useEffect(() => {
    if (!courseId || !activityId) return;
    fetchTests();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courseId, activityId]);

  const clearAnswers = async (instanceId) => {
    const next = new Set(clearing);
    next.add(instanceId);
    setClearing(next);

    try {
      const res = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/responses`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Failed');

      await fetchTests();
    } catch (e) {
      console.error('❌ Clear answers failed', e);
      alert('Failed to clear answers.');
    } finally {
      const n2 = new Set(clearing);
      n2.delete(instanceId);
      setClearing(n2);
    }
  };

  const deleteInstance = async (instanceId) => {
    setDeleting((previous) => new Set(previous).add(instanceId));
    try {
      const response = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data?.error || 'Failed to delete the test attempt.');
      await fetchTests();
    } catch (err) {
      console.error('Delete test instance failed:', err);
      alert(err?.message || 'Failed to delete the test attempt.');
    } finally {
      setDeleting((previous) => {
        const next = new Set(previous);
        next.delete(instanceId);
        return next;
      });
    }
  };

  const resetAllAttempts = async () => {
    setResetting(true);
    const failed = [];
    for (const t of tests) {
      try {
        const response = await fetch(`${API_BASE_URL}/api/activity-instances/${t.instance_id}`, {
          method: 'DELETE',
          credentials: 'include',
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) throw new Error(data?.error || `HTTP ${response.status}`);
      } catch (err) {
        failed.push(`${t.members?.[0]?.name || `attempt ${t.instance_id}`}: ${err?.message || err}`);
      }
    }
    setResetting(false);
    setResetOpen(false);
    if (failed.length) {
      alert(`Some attempts could not be deleted:\n${failed.join('\n')}`);
      await fetchTests();
      return;
    }
    navigate(`/test-setup/${courseId}/${activityId}`, { state: { courseName } });
  };

  const openReopenModal = (t) => {
    // Default reopen-until: 1 hour from now
    const defaultUntil = new Date(Date.now() + 60 * 60000);
    const pad = (n) => String(n).padStart(2, '0');
    const yr = defaultUntil.getFullYear();
    const mo = pad(defaultUntil.getMonth() + 1);
    const dy = pad(defaultUntil.getDate());
    const hr = pad(defaultUntil.getHours());
    const mn = pad(defaultUntil.getMinutes());
    const localDefault = yr + '-' + mo + '-' + dy + 'T' + hr + ':' + mn;
    setReopenModal({
      instanceId: t.instance_id,
      isSubmitted: !!t.submitted_at,
      reopenUntil: localDefault,
    });
  };

  const saveReopen = async () => {
    if (!reopenModal) return;
    setSavingReopen(true);
    try {
      const reopenUntilUtc = new Date(reopenModal.reopenUntil).toISOString();
      const res = await fetch(
        API_BASE_URL + '/api/activity-instances/' + reopenModal.instanceId + '/reopen',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ reopenUntil: reopenUntilUtc }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to reopen test');
      setReopenModal(null);
      await fetchTests();
    } catch (err) {
      console.error('Reopen failed:', err);
      alert(err.message || 'Failed to reopen test.');
    } finally {
      setSavingReopen(false);
    }
  };

  const handleMarkReviewedviewed = async (instanceId) => {
    const next = new Set(reviewing);
    next.add(instanceId);
    setReviewing(next);

    try {
      const res = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/mark-reviewed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to mark reviewed');

      await fetchTests();
    } catch (err) {
      console.error('❌ Mark reviewed failed:', err);
      alert(err.message || 'Failed to mark reviewed.');
    } finally {
      const n2 = new Set(reviewing);
      n2.delete(instanceId);
      setReviewing(n2);
    }
  };

  return (
    <Container className="mt-4">
      <h2>
        {activityTitle ? `Exam roster: ${activityTitle}` : 'Exam roster'}
        <Badge bg="warning" text="dark" className="ms-2">
          Professor-managed
        </Badge>
      </h2>
      {courseName && <h4 className="text-muted">{courseName}</h4>}
      {accessCode && (
        <div className="alert alert-warning d-flex align-items-center gap-4 mt-3" style={{fontSize:'1.1rem'}}>
          <div>
            <span className="fw-bold">🔑 Exam access code</span>
          </div>
          {codeVisible ? (
            <>
              <div style={{fontSize:'2.5rem', letterSpacing:'0.4em', fontFamily:'monospace', fontWeight:'bold'}}>
                {accessCode}
              </div>
              <button className="btn btn-sm btn-outline-secondary" onClick={() => setCodeVisible(false)}>
                Hide
              </button>
            </>
          ) : (
            <button className="btn btn-sm btn-warning fw-bold" onClick={() => setCodeVisible(true)}>
              Reveal Code
            </button>
          )}
          <div className="small text-muted">Students must type this to start the exam.</div>
        </div>
      )}
      <Alert variant="info" className="mt-3">
        This page shows the instructor-managed exam attempts. Students only see the exam workspace;
        this roster is for scheduling, reopening, reviewing, and clearing submissions.
        Students can look at their own test and its score as soon as they submit it. To keep it from
        them, hide the test on the class page once everyone has finished: nobody can open a hidden test.
      </Alert>

      {loading ? (
        <Spinner animation="border" />
      ) : error ? (
        <Alert variant="danger">{error}</Alert>
      ) : tests.length === 0 ? (
        <Alert variant="info">No test attempts found.</Alert>
      ) : (
        <Table striped bordered hover responsive className="mt-3">
          <thead>
            <tr>
              <th>Student</th>
              <th>Status</th>
              <th>Release</th>
              <th>Window</th>
              <th>Reopen until</th>
              <th>Submitted</th>
              <th>Score</th>
              <th style={{ width: 360 }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {tests.map((t) => {
              const instanceId = t.instance_id;

              const member = (t.members && t.members[0]) || {};
              const studentLabel = member.email
                ? `${member.name} <${member.email}>`
                : (member.name || '(unknown)');

              const hasTiming = !!t.test_start_at && Number(t.test_duration_minutes) > 0;
              const isSubmitted = !!t.submitted_at;
              const isGraded = !!t.graded_at;
              const isReviewed = !!t.review_complete;

              const earned = t.points_earned != null ? Number(t.points_earned) : null;
              const possible = t.points_possible != null ? Number(t.points_possible) : null;
              const hasScore = Number.isFinite(earned) && Number.isFinite(possible);
              const percent = hasScore && possible > 0
                ? ((earned / possible) * 100)
                : null;
              const percentLabel = percent == null
                ? null
                : `${Number.isInteger(percent) ? percent : percent.toFixed(1)}%`;

              let statusText = 'Not started';
              if (hasTiming) statusText = 'In progress';
              if (isSubmitted) statusText = 'Submitted';
              if (isGraded) statusText = 'Graded';
              if (isReviewed) statusText = 'Reviewed';

              return (
                <tr key={instanceId}>
                  <td>{studentLabel}</td>

                  <td>
                    {statusText}{' '}
                    {isReviewed ? (
                      <Badge bg="primary" className="ms-1">Reviewed</Badge>
                    ) : isGraded ? (
                      <Badge bg="info" className="ms-1">Graded</Badge>
                    ) : isSubmitted ? (
                      <Badge bg="success" className="ms-1">Submitted</Badge>
                    ) : hasTiming ? (
                      <Badge bg="secondary" className="ms-1">In progress</Badge>
                    ) : null}
                  </td>

                  <td>{t.test_start_at ? formatUtcToLocal(t.test_start_at) : '—'}</td>
                  <td>{hasTiming ? `${t.test_duration_minutes} min` : '—'}</td>
                  <td>{t.test_reopen_until ? formatUtcToLocal(t.test_reopen_until) : '—'}</td>
                  <td>{t.submitted_at ? formatUtcToLocal(t.submitted_at) : 'Not submitted'}</td>
                  <td>
                    {hasScore ? (
                      <div>
                        <div>{earned}/{possible}</div>
                        <div className="small text-muted">{percentLabel}</div>
                      </div>
                    ) : '—'}
                  </td>

                  <td>
                    <div className="d-flex flex-wrap gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => navigate(`/run/${instanceId}`, { state: { courseName } })}
                      >
                        View
                      </Button>

                      {hasTiming && canManage && (
                        <Button
                          variant={isSubmitted ? 'warning' : 'outline-secondary'}
                          size="sm"
                          onClick={() => openReopenModal(t)}
                        >
                          {isSubmitted ? 'Reopen (submitted)' : 'Reopen'}
                        </Button>
                      )}
                      {canManage && <Button
                        variant="outline-primary"
                        size="sm"
                        onClick={() => openEdit(t)}
                      >
                        Edit
                      </Button>}

                      {canManage && <Button
                        variant="outline-danger"
                        size="sm"
                        title="Danger zone (Clear / Delete)"
                        onClick={() => setDangerModal({ instanceId, studentLabel, action: null })}
                      >
                        ⚠️
                      </Button>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      {!loading && !error && tests.length > 0 && canManage && (
        <div className="d-flex justify-content-end mt-3 mb-4">
          <Button variant="outline-danger" onClick={() => setResetOpen(true)}>
            Reset test…
          </Button>
        </div>
      )}

      <Modal show={resetOpen} onHide={() => !resetting && setResetOpen(false)} centered>
        <Modal.Header closeButton={!resetting}>
          <Modal.Title>Reset this test?</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <div className="alert alert-danger mb-0">
            This permanently deletes <strong>all {tests.length} attempts</strong> for this test,
            including every student's saved answers, submissions, scores, and feedback
            {tests.some((t) => t.submitted_at) ? (
              <> — <strong>some students have already submitted</strong></>
            ) : null}.
            This cannot be undone.
            <div className="mt-2">
              Afterwards you will go to Test Setup to schedule it again.
            </div>
          </div>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setResetOpen(false)} disabled={resetting}>
            Cancel
          </Button>
          <Button variant="danger" onClick={resetAllAttempts} disabled={resetting}>
            {resetting ? 'Deleting…' : `Yes, delete all ${tests.length} attempts`}
          </Button>
        </Modal.Footer>
      </Modal>

      {/* Reopen test modal */}
      <Modal show={!!reopenModal} onHide={() => setReopenModal(null)} centered>
        <Modal.Header closeButton>
          <Modal.Title>Reopen test</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          {reopenModal && reopenModal.isSubmitted && (
            <div className="alert alert-warning py-2 small mb-3">
              This student already submitted. Reopening will clear their submission and grading
              so they can resubmit. Their answers will be preserved.
            </div>
          )}
          <Form.Group>
            <Form.Label>Open until (your local time)</Form.Label>
            <Form.Control
              type="datetime-local"
              value={reopenModal ? reopenModal.reopenUntil : ''}
              onChange={(e) => setReopenModal(function(prev) { return Object.assign({}, prev, { reopenUntil: e.target.value }); })}
            />
          </Form.Group>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setReopenModal(null)} disabled={savingReopen}>
            Cancel
          </Button>
          <Button
            variant={reopenModal && reopenModal.isSubmitted ? 'warning' : 'primary'}
            onClick={saveReopen}
            disabled={savingReopen}
          >
            {savingReopen ? 'Saving…' : (reopenModal && reopenModal.isSubmitted ? 'Reopen & clear submission' : 'Save')}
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
            <strong>{dangerModal && dangerModal.studentLabel}</strong>
          </p>

          {dangerModal && dangerModal.action === 'clear' ? (
            <div className="alert alert-danger">
              <strong>Are you sure?</strong> This will permanently delete all saved answers for{' '}
              <strong>{dangerModal.studentLabel}</strong>. This cannot be undone.
              <div className="d-flex gap-2 mt-3">
                <Button
                  variant="danger"
                  disabled={clearing.has(dangerModal.instanceId)}
                  onClick={() => {
                    clearAnswers(dangerModal.instanceId);
                    setDangerModal(null);
                  }}
                >
                  {clearing.has(dangerModal.instanceId) ? 'Clearing…' : 'Yes, clear all answers'}
                </Button>
                <Button variant="secondary" onClick={() => setDangerModal((p) => ({ ...p, action: null }))}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : dangerModal && dangerModal.action === 'delete' ? (
            <div className="alert alert-danger">
              <strong>Are you sure?</strong> This will permanently delete the test attempt and all
              data (membership, saved work, submission, scores, feedback) for{' '}
              <strong>{dangerModal.studentLabel}</strong>. This cannot be undone.
              <div className="d-flex gap-2 mt-3">
                <Button
                  variant="danger"
                  disabled={deleting.has(dangerModal.instanceId)}
                  onClick={() => {
                    deleteInstance(dangerModal.instanceId);
                    setDangerModal(null);
                  }}
                >
                  {deleting.has(dangerModal.instanceId) ? 'Deleting…' : 'Yes, delete attempt'}
                </Button>
                <Button variant="secondary" onClick={() => setDangerModal((p) => ({ ...p, action: null }))}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div className="d-grid gap-2">
              <Button
                variant="outline-danger"
                onClick={() => setDangerModal((p) => ({ ...p, action: 'clear' }))}
              >
                Clear all answers
              </Button>
              <Button
                variant="danger"
                onClick={() => setDangerModal((p) => ({ ...p, action: 'delete' }))}
              >
                Delete test attempt
              </Button>
            </div>
          )}
        </Modal.Body>
        {(!dangerModal || !dangerModal.action) && (
          <Modal.Footer>
            <Button variant="secondary" onClick={() => setDangerModal(null)}>
              Cancel
            </Button>
          </Modal.Footer>
        )}
      </Modal>

      <Modal show={!!editing} onHide={() => setEditing(null)} centered>
        <Modal.Header closeButton>
          <Modal.Title>Edit test timing</Modal.Title>
        </Modal.Header>

        <Modal.Body>
          <Form.Group className="mb-3">
            <Form.Label>Start date & time</Form.Label>
            <Form.Control
              type="datetime-local"
              value={editing?.startAtLocal || ''}
              onChange={(e) => setEditing((prev) => ({ ...prev, startAtLocal: e.target.value }))}
            />
          </Form.Group>

          <Form.Group className="mb-3">
            <Form.Label>Duration (minutes)</Form.Label>
            <Form.Control
              type="number"
              min={1}
              value={editing?.durationMinutes ?? 30}
              onChange={(e) => setEditing((prev) => ({ ...prev, durationMinutes: e.target.value }))}
            />
          </Form.Group>

          <div className="text-muted small">
            Note: changing the start/duration affects lockout timing for this instance.
          </div>
        </Modal.Body>

        <Modal.Footer>
          <Button variant="secondary" onClick={() => setEditing(null)} disabled={savingEdit}>
            Cancel
          </Button>
          <Button variant="primary" onClick={saveEdit} disabled={savingEdit}>
            {savingEdit ? 'Saving…' : 'Save'}
          </Button>
        </Modal.Footer>
      </Modal>

    </Container>
  );
}
