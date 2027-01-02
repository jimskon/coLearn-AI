import React, { useState } from 'react';
import { Alert, Button, Col, Form, Row } from 'react-bootstrap';
import { API_BASE_URL } from '../../config';

const FIELDS = ['name', 'code', 'section', 'semester', 'year'];

/** The class's own details: name, join code and term. */
export default function ClassSettings({ course, onSaved }) {
  const [draft, setDraft] = useState(() => Object.fromEntries(FIELDS.map((f) => [f, course[f] ?? ''])));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  const changed = FIELDS.some((f) => String(draft[f]) !== String(course[f] ?? ''));
  const field = (name) => ({
    value: draft[name],
    disabled: !course.can_edit || saving,
    onChange: (e) => { setMessage(null); setDraft({ ...draft, [name]: e.target.value }); },
  });

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/courses/${course.id}`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'The changes could not be saved.');
      await onSaved();
      setMessage({ variant: 'success', text: 'Saved.' });
    } catch (err) {
      setMessage({ variant: 'danger', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="cp-main">
      <h1 className="cp-title">Settings</h1>
      <Form className="cp-form" onSubmit={save}>
        {!course.can_edit && <Alert variant="info">Only {course.instructor_name || 'the instructor'} can change these.</Alert>}
        <Form.Group className="mb-3" controlId="class-name">
          <Form.Label>Class name</Form.Label>
          <Form.Control {...field('name')} />
        </Form.Group>
        <Form.Group className="mb-3" controlId="class-code">
          <Form.Label>Join code</Form.Label>
          <Form.Control {...field('code')} />
          <Form.Text>Students type this under “Join a class”.</Form.Text>
        </Form.Group>
        <Row>
          <Col sm={4}>
            <Form.Group className="mb-3" controlId="class-section">
              <Form.Label>Section</Form.Label>
              <Form.Control {...field('section')} />
            </Form.Group>
          </Col>
          <Col sm={4}>
            <Form.Group className="mb-3" controlId="class-semester">
              <Form.Label>Semester</Form.Label>
              <Form.Select {...field('semester')}>
                <option value="spring">Spring</option>
                <option value="summer">Summer</option>
                <option value="fall">Fall</option>
              </Form.Select>
            </Form.Group>
          </Col>
          <Col sm={4}>
            <Form.Group className="mb-3" controlId="class-year">
              <Form.Label>Year</Form.Label>
              <Form.Control type="number" {...field('year')} />
            </Form.Group>
          </Col>
        </Row>
        <p className="cp-muted">Activities come from the library “{course.class_name || 'none'}”.</p>
        {message && <Alert variant={message.variant}>{message.text}</Alert>}
        {course.can_edit && <Button type="submit" disabled={!changed || saving}>{saving ? 'Saving…' : 'Save'}</Button>}
      </Form>
    </main>
  );
}
