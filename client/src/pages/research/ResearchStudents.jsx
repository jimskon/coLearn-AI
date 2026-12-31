import React from 'react';
import { Alert, Badge, Button, Card, Form, Spinner, Table } from 'react-bootstrap';
import { API_BASE_URL } from '../../config';
import { choicesToSave, startingChoices } from '../../utils/researchStudents';

async function request(method, body) {
  const res = await fetch(`${API_BASE_URL}/api/research/students`, {
    method,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error || 'Something went wrong. Try again.');
  return json.classes || [];
}

/** Choose who is part of the research on these classes, before statistics are computed. */
export default function ResearchStudents({ courseIds, labels, onSaved, onCancel }) {
  const [classes, setClasses] = React.useState(null);
  const [checked, setChecked] = React.useState({});
  const [filter, setFilter] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const key = courseIds.join(',');

  React.useEffect(() => {
    let cancelled = false;
    request('POST', { courseIds: key.split(',').map(Number) })
      .then((list) => {
        if (cancelled) return;
        setClasses(list);
        setChecked(startingChoices(list));
      })
      .catch((err) => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [key]);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await request('PUT', { classes: choicesToSave(classes, checked) });
      onSaved();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  const everyone = (classes || []).flatMap((c) => c.students.map((s) => ({ ...s, box: `${c.courseId}:${s.id}` })));
  const out = everyone.filter((s) => !checked[s.box]);
  const back = everyone.filter((s) => checked[s.box] && s.included === false);
  const q = filter.trim().toLowerCase();
  const shown = (s) => !q || [s.name, s.email].some((v) => String(v || '').toLowerCase().includes(q));

  return (
    <Card className="mb-3">
      <Card.Header className="fw-semibold">Students in this research</Card.Header>
      <Card.Body className="border-bottom">
        <p className="mb-2">
          Uncheck every student who did not agree to take part. Each run they were in is left out for the whole
          group, in all statistics and exports. Grades, answers and your class pages do not change.
        </p>
        <p className="mb-0 small text-muted">
          Saved for the class, for everyone who researches it. You are asked again when a class has new students.
        </p>
      </Card.Body>
      {error ? <Alert variant="danger" className="m-3 mb-0">{error}</Alert> : null}
      {!classes && !error ? <Card.Body><Spinner size="sm" animation="border" /> Loading students…</Card.Body> : null}
      {classes ? (
        <>
          <Card.Body className="py-2 border-bottom">
            <Form.Control size="sm" placeholder="Find a student by name or email…" aria-label="Find a student" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ maxWidth: 300 }} />
          </Card.Body>
          {classes.map((c) => (
            <div key={c.courseId}>
              <div className="px-3 pt-3 pb-1 fw-semibold">{labels.get(c.courseId) || `Class ${c.courseId}`}</div>
              <Table hover size="sm" className="mb-0">
                <thead>
                  <tr><th style={{ width: 48 }}><span className="visually-hidden">Included</span></th><th>Student</th><th>Email</th><th className="text-end pe-3">Activity runs</th></tr>
                </thead>
                <tbody>
                  {c.students.filter(shown).map((s) => {
                    const box = `${c.courseId}:${s.id}`;
                    const toggle = () => setChecked((was) => ({ ...was, [box]: !was[box] }));
                    return (
                      <tr key={s.id} onClick={toggle} style={{ cursor: 'pointer' }} className={checked[box] ? '' : 'table-warning'}>
                        <td className="ps-3">
                          <Form.Check checked={!!checked[box]} onChange={toggle} onClick={(e) => e.stopPropagation()} aria-label={`Include ${s.name || s.email}`} />
                        </td>
                        <td>
                          {s.name || '—'}
                          {!checked[box] ? <Badge bg="warning" text="dark" className="ms-2">Left out</Badge> : null}
                          {s.included == null && classes.some((x) => x.students.some((y) => y.included != null)) ? <Badge bg="info" text="dark" className="ms-2">New</Badge> : null}
                          {s.leftOutElsewhere.length ? <div className="small text-muted">Left out of {s.leftOutElsewhere.join(', ')}</div> : null}
                        </td>
                        <td className="small text-muted">{s.email}</td>
                        <td className="text-end pe-3">{s.runs}</td>
                      </tr>
                    );
                  })}
                  {!c.students.some(shown) ? <tr><td colSpan={4} className="text-muted text-center py-3">{c.students.length ? 'No students match.' : 'This class has no students.'}</td></tr> : null}
                </tbody>
              </Table>
            </div>
          ))}
          <Card.Footer>
            {back.length ? (
              <Alert variant="warning" className="py-2 mb-2">
                This puts back {back.map((s) => s.name || s.email).join(', ')}, left out before. Do this only if they agreed to take part.
              </Alert>
            ) : null}
            <div className="d-flex align-items-center gap-2 flex-wrap">
              <Button size="sm" onClick={save} disabled={busy}>
                {busy ? <Spinner size="sm" animation="border" className="me-1" /> : null}
                Save and generate
              </Button>
              {onCancel ? <Button size="sm" variant="outline-secondary" onClick={onCancel} disabled={busy}>Cancel</Button> : null}
              <span className="small text-muted">
                {out.length ? `Left out: ${out.map((s) => s.name || s.email).join(', ')}` : `All ${everyone.length} included`}
              </span>
            </div>
          </Card.Footer>
        </>
      ) : null}
    </Card>
  );
}
