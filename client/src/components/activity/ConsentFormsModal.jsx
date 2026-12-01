import React, { useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Form, Modal, Spinner } from 'react-bootstrap';
import { API_BASE_URL } from '../../config';
import { formatLocalDateTime } from '../../utils/time';

/**
 * Printable consent forms for one course, one per enrolled student, each
 * stamped with the student's name and research study ID (S-…, the same ID the
 * research exports use). Opened from the activity editor.
 *
 * The built-in form is the coLearn-AI collaboration study's consent; an
 * instructor can upload a different one (.docx, .html, .md, .txt). Templates
 * may use {{student_name}}, {{study_id}} and {{course}}; a template without
 * {{study_id}} gets a name and ID line at the top.
 */

const ACCEPT = '.docx,.html,.htm,.md,.txt';

const PRINT_CSS = `
  @page { size: letter; margin: 0.75in; }
  body { font-family: "Times New Roman", Times, serif; font-size: 11.5pt; line-height: 1.4; color: #000; margin: 0; }
  .consent-form { page-break-after: always; break-after: page; position: relative; }
  .consent-form:last-child { page-break-after: auto; break-after: auto; }
  .consent-copy { position: absolute; top: 0; right: 0; font: italic 9pt sans-serif; color: #555; }
  .consent-ids { border: 1px solid #000; padding: 6px 10px; font-size: 11pt; }
  h1 { font-size: 16pt; margin: 0 0 10px; }
  h2 { font-size: 12pt; margin: 14px 0 4px; }
  p { margin: 0 0 8px; }
  img { max-width: 100%; }
  .screen-note { font: 14px sans-serif; padding: 12px; background: #fff3cd; margin-bottom: 16px; }
  @media print { .screen-note { display: none; } }
`;

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function printDocument({ forms, course, activityTitle, copies }) {
  const labels = copies === 2 ? ['Return this copy', 'Your copy to keep'] : [''];
  const pages = forms.flatMap((f) => labels.map((label) => (
    `<section class="consent-form">${label ? `<div class="consent-copy">${escapeHtml(label)}</div>` : ''}${f.html}</section>`
  )));
  return `<!doctype html><html><head><meta charset="utf-8">
<title>Consent forms · ${escapeHtml(course.label)}</title><style>${PRINT_CSS}</style></head><body>
<div class="screen-note">${forms.length} student${forms.length === 1 ? '' : 's'} · ${escapeHtml(course.label)} · ${escapeHtml(activityTitle || '')}.
These pages link each student's name to their study ID: keep printed copies with the consent administrator.</div>
${pages.join('\n')}</body></html>`;
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}

async function api(path, options = {}) {
  const res = await fetch(`${API_BASE_URL}/api/consent${path}`, {
    credentials: 'include',
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export default function ConsentFormsModal({ show, onHide, activityId }) {
  const [info, setInfo] = useState(null);
  const [courseId, setCourseId] = useState('');
  const [copies, setCopies] = useState(1);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const fileRef = useRef(null);

  useEffect(() => {
    if (!show || !activityId) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setNotice('');
    api(`/activities/${activityId}`)
      .then((data) => {
        if (cancelled) return;
        setInfo(data);
        setCourseId((prev) => (data.courses.some((c) => String(c.id) === String(prev)) ? prev : String(data.courses[0]?.id || '')));
      })
      .catch((err) => !cancelled && setError(err.message))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [show, activityId]);

  const template = info?.template;

  const upload = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBusy('upload');
    setError('');
    setNotice('');
    try {
      const data = await api(`/activities/${activityId}/template`, {
        method: 'PUT',
        body: JSON.stringify({ filename: file.name, data: await readAsBase64(file) }),
      });
      setInfo((prev) => ({ ...prev, template: data.template }));
      setNotice(`Using “${file.name}” for this activity.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const resetTemplate = async () => {
    setBusy('reset');
    setError('');
    setNotice('');
    try {
      const data = await api(`/activities/${activityId}/template`, { method: 'DELETE' });
      setInfo((prev) => ({ ...prev, template: data.template }));
      setNotice('Back to the built-in consent form.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const print = async () => {
    // Open the window during the click so pop-up blockers allow it.
    const win = window.open('', '_blank');
    if (!win) {
      setError('The browser blocked the print window. Allow pop-ups for this site and try again.');
      return;
    }
    win.document.write('<p style="font:14px sans-serif">Preparing consent forms…</p>');
    setBusy('print');
    setError('');
    setNotice('');
    try {
      const data = await api(`/activities/${activityId}/forms?courseId=${encodeURIComponent(courseId)}`);
      if (!data.forms.length) {
        win.close();
        setError('No students are enrolled in this course.');
        return;
      }
      win.document.open();
      win.document.write(printDocument({ forms: data.forms, course: data.course, activityTitle: info?.activity?.title, copies }));
      win.document.close();
      win.focus();
      setTimeout(() => win.print(), 300);
      setNotice(`Prepared ${data.forms.length} form${data.forms.length === 1 ? '' : 's'}${copies === 2 ? ' (2 copies each)' : ''} for ${data.course.label}.`);
    } catch (err) {
      win.close();
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <Modal show={show} onHide={onHide} size="lg" scrollable>
      <Modal.Header closeButton>
        <Modal.Title>Consent forms</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {loading ? <div className="text-center py-4"><Spinner animation="border" size="sm" /> Loading…</div> : null}
        {error ? <Alert variant="danger" className="py-2">{error}</Alert> : null}
        {notice ? <Alert variant="success" className="py-2">{notice}</Alert> : null}
        {info ? (
          <>
            <p className="small text-muted mb-3">
              Prints one consent form per student in the course, each with the student’s name and study ID
              (the same ID used in research exports and on the questionnaire).
            </p>

            <Form.Group className="mb-3">
              <Form.Label className="fw-semibold">Course</Form.Label>
              {info.courses.length ? (
                <Form.Select value={courseId} onChange={(e) => setCourseId(e.target.value)} aria-label="Course">
                  {info.courses.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                </Form.Select>
              ) : (
                <div className="small text-muted">You have no courses for this class yet.</div>
              )}
            </Form.Group>

            <Form.Group className="mb-3">
              <Form.Label className="fw-semibold">Form</Form.Label>
              <div className="d-flex flex-wrap align-items-center gap-2">
                <Badge bg={template.source === 'uploaded' ? 'primary' : 'secondary'}>
                  {template.source === 'uploaded' ? 'Uploaded' : 'Built-in'}
                </Badge>
                <span className="small">{template.filename}</span>
                {template.updatedAt ? (
                  <span className="small text-muted">· {template.uploadedBy ? `${template.uploadedBy}, ` : ''}{formatLocalDateTime(template.updatedAt)}</span>
                ) : null}
              </div>
              <div className="d-flex flex-wrap gap-2 mt-2">
                <Button size="sm" variant="outline-primary" disabled={!!busy} onClick={() => fileRef.current?.click()}>
                  {busy === 'upload' ? <Spinner animation="border" size="sm" /> : 'Upload a different form…'}
                </Button>
                {template.source === 'uploaded' ? (
                  <Button size="sm" variant="outline-secondary" disabled={!!busy} onClick={resetTemplate}>
                    Use the built-in form
                  </Button>
                ) : null}
                <input ref={fileRef} type="file" accept={ACCEPT} className="d-none" onChange={upload} />
              </div>
              <Form.Text>
                Word (.docx), HTML, Markdown, or text. Type <code>{'{{student_name}}'}</code>, <code>{'{{study_id}}'}</code> and{' '}
                <code>{'{{course}}'}</code> where they should appear
                {template.hasStudyIdPlaceholder ? '.' : '; this form has no {{study_id}}, so a name and study ID line is added at the top.'}
              </Form.Text>
            </Form.Group>

            <Form.Group className="mb-3">
              <Form.Label className="fw-semibold">Copies per student</Form.Label>
              <div>
                <Form.Check inline type="radio" id="consent-copies-1" label="1" checked={copies === 1} onChange={() => setCopies(1)} />
                <Form.Check inline type="radio" id="consent-copies-2" label="2 (one to return, one to keep)" checked={copies === 2} onChange={() => setCopies(2)} />
              </div>
            </Form.Group>

            <div className="fw-semibold mb-1">Preview</div>
            <iframe
              title="Consent form preview"
              sandbox=""
              srcDoc={`<!doctype html><html><head><meta charset="utf-8"><style>${PRINT_CSS} body{padding:16px}</style></head><body>${template.html}</body></html>`}
              style={{ width: '100%', height: 360, border: '1px solid #ccc', borderRadius: 4, background: '#fff' }}
            />
          </>
        ) : null}
      </Modal.Body>
      <Modal.Footer>
        <span className="small text-muted me-auto">Printing is recorded in the audit log.</span>
        <Button variant="secondary" onClick={onHide}>Close</Button>
        <Button variant="primary" disabled={!info?.courses?.length || !courseId || !!busy} onClick={print}>
          {busy === 'print' ? <Spinner animation="border" size="sm" /> : 'Print forms'}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
