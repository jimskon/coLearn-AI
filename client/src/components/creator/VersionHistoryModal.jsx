import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Badge, Button, ButtonGroup, Modal, Spinner } from 'react-bootstrap';
import { API_BASE_URL } from '../../config';
import { formatLocalDateTime } from '../../utils/time';
import { collapseUnchanged, countChanges, diffLines } from '../../utils/lineDiff';
import { comparable, courseName, groupsText, versionSource } from '../../utils/versions';

const LINE = {
  same: { background: 'transparent', mark: ' ' },
  add: { background: 'rgba(25, 135, 84, 0.16)', mark: '+' },
  del: { background: 'rgba(220, 53, 69, 0.14)', mark: '\u2212' },
};

async function request(path, body) {
  const res = await fetch(`${API_BASE_URL}/api/activities/${path}`, {
    credentials: 'include',
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || 'Something went wrong. Try again.');
  return data;
}

function Changes({ from: before, to: after }) {
  const { from, to, namesAdded } = comparable(before, after);
  const diff = diffLines(from, to);
  const { added, removed } = countChanges(diff);
  if (!added && !removed) {
    return <div className="text-muted small p-2">{namesAdded ? 'Only question names were added.' : 'The text is the same.'}</div>;
  }
  return (
    <>
      <div className="small text-muted mb-1">{`+${added} \u2212${removed} lines${namesAdded ? ', and question names were added' : ''}`}</div>
      <div className="border rounded font-monospace small" style={{ maxHeight: '45vh', overflow: 'auto' }}>
        {collapseUnchanged(diff, 2).map((line, i) => (line.type === 'skip' ? (
          <div key={i} className="text-muted fst-italic px-2 border-top border-bottom">
            {`\u22ef ${line.count} unchanged line${line.count === 1 ? '' : 's'}`}
          </div>
        ) : (
          <div key={i} className="px-2" style={{ background: LINE[line.type].background, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {LINE[line.type].mark} {line.text}
          </div>
        )))}
      </div>
    </>
  );
}

/** Every saved version of an activity: what changed, restoring one, and which classes are on an older one. */
export default function VersionHistoryModal({ show, onHide, activityId, revision, leaseToken, blocked, onRestored, onMoved }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(null); // { number, against: 'before' | 'current', text, other }
  const [done, setDone] = useState('');

  const load = useCallback(async () => setData(await request(`${activityId}/versions`)), [activityId]);
  const run = async (work) => {
    setBusy(true);
    setError('');
    try { await work(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  };

  useEffect(() => {
    if (!show) return;
    setOpen(null);
    setDone('');
    run(load);
  }, [show, load]);

  const versions = data?.versions || [];
  const current = versions[0]?.number;

  const view = (number, against) => run(async () => {
    const other = against === 'current' ? current : number - 1;
    const [a, b] = await Promise.all([number, other].map((n) => (n > 0 ? request(`${activityId}/versions/${n}`) : { text: '' })));
    setOpen({ number, against, text: a.text, other: b.text });
  });

  const restore = (number) => {
    if (!window.confirm(`Make version ${number} the current text again? It is saved as a new version, so nothing is lost.`)) return;
    run(async () => {
      const result = await request(`${activityId}/versions/${number}/restore`, {
        expected_revision: revision ?? 0, edit_lease_token: leaseToken() || undefined,
      });
      onRestored(result);
      setOpen(null);
      setDone(`Version ${number} is the current text again.`);
      await load();
    });
  };

  const move = (course, which) => {
    const tests = which === 'finishedTests';
    const question = tests
      ? `Regrade these tests with version ${current}? Their grades change only when you regrade each one.`
      : `Move these groups to version ${current}? They see it when they reload the page.`;
    if (!window.confirm(`${question}\n\nEach answer stays with the question of the same name, such as 2a, even if it moved.`)) return;
    run(async () => {
      const result = await request(`${activityId}/move-groups`, { courseId: course.courseId, which });
      const what = tests ? 'test' : 'group';
      onMoved();
      setDone(`Moved ${result.moved} ${what}${result.moved === 1 ? '' : 's'} to version ${result.version}.`);
      await load();
    });
  };

  return (
    <Modal show={show} onHide={onHide} size="lg" centered scrollable>
      <Modal.Header closeButton>
        <Modal.Title>Version history {busy ? <Spinner size="sm" animation="border" className="ms-2" /> : null}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <p className="text-muted small">
          Every save is kept. A group stays on the version it started with, so editing never changes
          work in progress or past answers. Demos always show the current text.
        </p>
        {error ? <Alert variant="danger" className="py-2">{error}</Alert> : null}
        {done ? <Alert variant="success" className="py-2">{done}</Alert> : null}
        {blocked ? <Alert variant="info" className="py-2">{blocked}</Alert> : null}

        {(data?.groups_behind || []).map((course) => (
          <div key={course.courseId} className="border rounded p-2 mb-2">
            <div className="fw-semibold">{courseName(course)}</div>
            <div className="small text-muted">
              On an older version{course.lastWorked ? `, last worked on ${formatLocalDateTime(course.lastWorked)}` : ''}
            </div>
            <div className="d-flex flex-wrap gap-2 mt-2">
              {course.working ? (
                <Button size="sm" variant="outline-primary" disabled={busy} onClick={() => move(course, 'working')}>
                  Move {course.working} unfinished group{course.working === 1 ? '' : 's'} to version {current}
                </Button>
              ) : null}
              {course.finishedTests ? (
                <Button size="sm" variant="outline-primary" disabled={busy} onClick={() => move(course, 'finishedTests')}>
                  Use version {current} to regrade {course.finishedTests} finished test{course.finishedTests === 1 ? '' : 's'}
                </Button>
              ) : null}
            </div>
          </div>
        ))}

        {data && !versions.length ? <div className="text-muted">Nothing has been saved yet.</div> : null}
        {versions.map((v) => (
          <div key={v.number} className="border-top py-2">
            <div className="d-flex flex-wrap align-items-center gap-2">
              <div className="flex-grow-1">
                <span className="fw-semibold">Version {v.number}</span>
                {v.number === current ? <Badge bg="success" className="ms-2">Current</Badge> : null}
                <div className="small text-muted">
                  {[formatLocalDateTime(v.savedAt), v.savedBy, versionSource(v), groupsText(v.groups)].filter(Boolean).join(' · ')}
                </div>
              </div>
              <Button
                size="sm" variant="outline-secondary" disabled={busy}
                aria-expanded={open?.number === v.number}
                onClick={() => (open?.number === v.number ? setOpen(null) : view(v.number, v.number > 1 ? 'before' : 'current'))}
              >
                {open?.number === v.number ? 'Close' : 'Changes'}
              </Button>
              {v.number !== current ? (
                <Button size="sm" variant="outline-primary" disabled={busy || !!blocked} onClick={() => restore(v.number)}>
                  Restore
                </Button>
              ) : null}
            </div>
            {open?.number === v.number ? (
              <div className="mt-2">
                {v.number > 1 && v.number !== current ? (
                  <ButtonGroup size="sm" className="mb-2">
                    {[['before', 'What this version changed'], ['current', 'What changed since']].map(([against, label]) => (
                      <Button
                        key={against} disabled={busy}
                        variant={open.against === against ? 'secondary' : 'outline-secondary'}
                        onClick={() => view(v.number, against)}
                      >
                        {label}
                      </Button>
                    ))}
                  </ButtonGroup>
                ) : (
                  <div className="small fw-semibold">{open.against === 'current' ? 'What changed since' : 'What this version changed'}</div>
                )}
                {open.against === 'current'
                  ? <Changes from={open.text} to={open.other} />
                  : <Changes from={open.other} to={open.text} />}
              </div>
            ) : null}
          </div>
        ))}
      </Modal.Body>
    </Modal>
  );
}
