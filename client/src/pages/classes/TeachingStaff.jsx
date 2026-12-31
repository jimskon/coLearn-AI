import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Form, Table } from 'react-bootstrap';
import { API_BASE_URL } from '../../config';
import { ROLE_LABELS } from '../../utils/classPages';

const WHAT_THEY_MAY_DO = {
  'co-instructor': 'Can do everything you can, except delete the class and change this list.',
  ta: 'Can run activities live, see all work and grade it. Cannot change the students, the schedule or the settings, or delete work.',
};

/** Who teaches a class and who helps. Its instructor can change the helpers. */
export default function TeachingStaff({ courseId, onChanged }) {
  const [data, setData] = useState(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('ta');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [removing, setRemoving] = useState(null);

  const request = useCallback(async (path = '', method = 'GET', body) => {
    const res = await fetch(`${API_BASE_URL}/api/courses/${courseId}/staff${path}`, {
      method,
      credentials: 'include',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || 'That did not work. Try again.');
    return json;
  }, [courseId]);

  useEffect(() => {
    let stale = false;
    request().then(
      (json) => { if (!stale) setData(json); },
      (err) => { if (!stale) setMessage({ variant: 'danger', text: err.message }); }
    );
    return () => { stale = true; };
  }, [request]);

  const change = async (work, done) => {
    setBusy(true);
    setMessage(null);
    try {
      setData(await work());
      setMessage({ variant: 'success', text: done });
      onChanged?.();
      return true;
    } catch (err) {
      setMessage({ variant: 'danger', text: err.message });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (e) => {
    e.preventDefault();
    if (await change(() => request('', 'POST', { email, role }), `Added ${email.trim()} as ${ROLE_LABELS[role].toLowerCase()}.`)) setEmail('');
  };

  const canChange = Boolean(data?.can_staff);

  return (
    <section className="mb-4">
      <h3>Teaching staff</h3>
      {message && <Alert variant={message.variant} dismissible onClose={() => setMessage(null)}>{message.text}</Alert>}
      {data && (
        <Table striped bordered hover>
          <thead><tr><th>Name</th><th>Email</th><th>Role in this class</th>{canChange && <th>Actions</th>}</tr></thead>
          <tbody>
            {data.staff.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td>{p.email}</td>
                <td>
                  {canChange && p.role !== 'instructor' ? (
                    <Form.Select
                      size="sm"
                      aria-label={`Role of ${p.name}`}
                      value={p.role}
                      disabled={busy}
                      onChange={(e) => change(() => request(`/${p.id}`, 'PUT', { role: e.target.value }), `${p.name}: ${ROLE_LABELS[e.target.value].toLowerCase()}.`)}
                    >
                      {p.role === 'joined' && <option value="joined" disabled>Instructor who joined with the class code</option>}
                      <option value="co-instructor">{ROLE_LABELS['co-instructor']}</option>
                      <option value="ta">{ROLE_LABELS.ta}</option>
                    </Form.Select>
                  ) : p.role === 'joined' ? 'Instructor who joined with the class code' : ROLE_LABELS[p.role]}
                </td>
                {canChange && (
                  <td>
                    {p.role === 'instructor' ? null : removing === p.id ? (
                      <span className="d-flex gap-2 align-items-center flex-wrap">
                        <span>Remove {p.name} from this class?</span>
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={busy}
                          onClick={async () => {
                            await change(() => request(`/${p.id}`, 'DELETE'), `${p.name} no longer helps teach this class.`);
                            setRemoving(null);
                          }}
                        >
                          Yes, remove
                        </Button>
                        <Button size="sm" variant="secondary" disabled={busy} onClick={() => setRemoving(null)}>Cancel</Button>
                      </span>
                    ) : (
                      <Button size="sm" variant="danger" disabled={busy} onClick={() => setRemoving(p.id)}>Remove</Button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {canChange && (
        <Form onSubmit={add} className="d-flex gap-2 align-items-end flex-wrap">
          <Form.Group controlId="staff-email" style={{ flex: '1 1 220px', maxWidth: 340 }}>
            <Form.Label>Email of the person who helps</Form.Label>
            <Form.Control type="email" autoComplete="off" value={email} disabled={busy} onChange={(e) => setEmail(e.target.value)} />
          </Form.Group>
          <Form.Group controlId="staff-role">
            <Form.Label>Role</Form.Label>
            <Form.Select value={role} disabled={busy} onChange={(e) => setRole(e.target.value)}>
              <option value="ta">{ROLE_LABELS.ta}</option>
              <option value="co-instructor">{ROLE_LABELS['co-instructor']}</option>
            </Form.Select>
          </Form.Group>
          <Button type="submit" disabled={busy || !email.trim()}>Add</Button>
          <Form.Text className="text-muted w-100 mt-0">
            {WHAT_THEY_MAY_DO[role]} They need an account first; the role counts in this class only.
          </Form.Text>
        </Form>
      )}
    </section>
  );
}
