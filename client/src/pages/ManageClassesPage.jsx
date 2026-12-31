// pages/ManageClassesPage.jsx
import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useUser } from '../context/UserContext';
import { API_BASE_URL } from '../config';
import { Table, Button, Form, Container, Modal } from 'react-bootstrap';
// One copy of the policy text, shared with the server, so the dialog cannot
// advertise a default the server has stopped applying.
import defaultClassGuidance from '../../../shared/defaultClassGuidance.cjs';

const { DEFAULT_CLASS_GUIDANCE } = defaultClassGuidance;

export default function ManageClassesPage() {
  const { user } = useUser();
  const navigate = useNavigate();
  const [classes, setClasses] = useState([]);
  const [showClassModal, setShowClassModal] = useState(false);
  const emptyForm = {
    id: null,
    name: '',
    level: '',
    topic_domain: '',
    description: '',
    ai_guidance: '',
    demo_mode: false,
  };
  const [classForm, setClassForm] = useState(emptyForm);
  const [isSaving, setIsSaving] = useState(false);
  const [modalError, setModalError] = useState('');

  useEffect(() => {
    if (!user || (user.role !== 'root' && user.role !== 'creator')) {
      navigate('/dashboard');
    } else {
      fetch(`${API_BASE_URL}/api/classes`, { credentials: 'include' })
        .then(res => res.json())
        .then(data => setClasses(data));
    }
  }, [user, navigate]);

  const openCreateModal = () => {
    setClassForm(emptyForm);
    setModalError('');
    setShowClassModal(true);
  };

  // Every field is forced to a string before it reaches the form.
  //
  // `|| ''` only guards null and undefined -- it passes anything else straight
  // through, and the dialog then calls .trim() on ai_guidance. A value that is
  // not a string (a Buffer serialised as {type:'Buffer',data:[...]} when the
  // column is BLOB rather than TEXT, for instance) has no .trim, the render
  // throws, and React unmounts the subtree. The dialog simply never appears,
  // with nothing on screen to say why. Create Class was unaffected because it
  // starts from '' and never reaches that call.
  const asText = (value) => {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    // A Buffer that has been through JSON, which is how a BLOB column arrives.
    if (Array.isArray(value?.data)) {
      try { return new TextDecoder().decode(new Uint8Array(value.data)); } catch { return ''; }
    }
    return String(value);
  };

  const openEditModal = (classRow) => {
    setClassForm({
      id: classRow.id,
      name: asText(classRow.name),
      level: asText(classRow.level),
      topic_domain: asText(classRow.topic_domain),
      description: asText(classRow.description),
      ai_guidance: asText(classRow.ai_guidance),
      demo_mode: Boolean(classRow.demo_mode),
    });
    setModalError('');
    setShowClassModal(true);
  };

  // Delete confirmation: { id, label } of the item to delete, or null.
  const [confirmDelete, setConfirmDelete] = useState(null);

  const handleDelete = async (id) => {
    await fetch(`${API_BASE_URL}/api/classes/${id}`, { credentials: 'include', method: 'DELETE' });
    setClasses(classes.filter(c => c.id !== id));
  };

  const handleModalFieldChange = (e) => {
    const { name, type, checked, value } = e.target;
    setClassForm({ ...classForm, [name]: type === 'checkbox' ? checked : value });
  };

  const handleSaveClass = async (e) => {
    e?.preventDefault?.();
    const trimmedName = classForm.name.trim();

    if (!trimmedName) {
      setModalError('Class name is required.');
      return;
    }

    setIsSaving(true);
    setModalError('');

    const payload = {
      name: trimmedName,
      level: classForm.level.trim() || null,
      topic_domain: classForm.topic_domain.trim() || null,
      description: classForm.description.trim() || null,
      ai_guidance: classForm.ai_guidance.trim() || null,
      demo_mode: Boolean(classForm.demo_mode),
    };

    try {
      const isEditing = Boolean(classForm.id);
      const res = await fetch(
        isEditing
          ? `${API_BASE_URL}/api/classes/${classForm.id}`
          : `${API_BASE_URL}/api/classes`,
        {
          credentials: 'include',
          method: isEditing ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            isEditing ? payload : { ...payload, createdBy: user.id }
          ),
        }
      );

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to save class');
      }

      if (isEditing) {
        setClasses(classes.map(c => (String(c.id) === String(data.id) ? data : c)));
      } else {
        setClasses([...classes, data]);
      }

      setShowClassModal(false);
      setClassForm(emptyForm);
    } catch (err) {
      setModalError(err.message || 'Failed to save class');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Container>
      <h2 className="mb-4">Manage Classes</h2>

      <div className="d-flex justify-content-between align-items-center mb-3">
        <h4 className="mb-0">Existing Classes</h4>
        <Button type="button" variant="primary" onClick={openCreateModal}>
          Create Class
        </Button>
      </div>

      <Table striped bordered hover>
        <thead>
          <tr>
            <th>Name</th>
            <th>Level</th>
            <th>Topic / Domain</th>
            <th>Mode</th>
            <th>Description</th>
            <th style={{ width: '30%' }}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {classes.map(c => (
            <tr key={c.id}>
              <td>{c.name}</td>
              <td>{c.level || <span className="text-muted">—</span>}</td>
              <td>{c.topic_domain || <span className="text-muted">—</span>}</td>
              <td>
                {c.demo_mode ? <span className="badge bg-warning text-dark">Demo</span> : <span className="text-muted">Standard</span>}
              </td>
              <td>{c.description || <span className="text-muted">—</span>}</td>
              <td>
                <Button type="button" variant="success" size="sm" onClick={() => openEditModal(c)} className="me-2">Update</Button>
                <Button type="button" variant="info" size="sm" onClick={() => navigate(`/class/${c.id}`)} className="me-2">Manage</Button>
                <Button type="button" variant="danger" size="sm" onClick={() => setConfirmDelete({ id: c.id, label: c.name })}>Delete</Button>
              </td>
            </tr>
          ))}
        </tbody>
      </Table>

      <Modal show={showClassModal} onHide={() => !isSaving && setShowClassModal(false)} centered>
        <Modal.Header closeButton={!isSaving}>
          <Modal.Title>{classForm.id ? 'Update Class' : 'Create Class'}</Modal.Title>
        </Modal.Header>
        <Form onSubmit={handleSaveClass}>
          {/*
            The body scrolls itself rather than via Modal's `scrollable` prop.
            This dialog outgrew the window when it gained the Class AI Guidance
            textarea, its two links and a help paragraph -- everything below
            Description was clipped with no scrollbar, so the field read as
            having been removed.

            `scrollable` is the obvious fix and it is wrong here: it puts
            overflow:hidden on .modal-content and expects .modal-body to be a
            flex child of it, but this dialog has a <form> in between. The form
            does not flex, the body collapses to nothing, and the whole dialog
            renders as an empty sliver -- which looks exactly like the modal
            failing to open. Constraining the body directly does not care what
            wraps it.
          */}
          <Modal.Body style={{ maxHeight: '70vh', overflowY: 'auto' }}>
            <Form.Group className="mb-3" controlId="className">
              <Form.Label>Class Name</Form.Label>
              <Form.Control
                type="text"
                name="name"
                value={classForm.name}
                onChange={handleModalFieldChange}
                placeholder="Enter class name"
                autoFocus
              />
            </Form.Group>
            <Form.Group className="mb-3" controlId="classLevel">
              <Form.Label>Level</Form.Label>
              <Form.Control
                type="text"
                name="level"
                value={classForm.level}
                onChange={handleModalFieldChange}
                placeholder="First-year college"
              />
            </Form.Group>
            <Form.Group className="mb-3" controlId="classTopicDomain">
              <Form.Label>Topic / Domain</Form.Label>
              <Form.Control
                type="text"
                name="topic_domain"
                value={classForm.topic_domain}
                onChange={handleModalFieldChange}
                placeholder="Computer Science"
              />
            </Form.Group>
            <Form.Group controlId="classDescription">
              <Form.Label>Description</Form.Label>
              <Form.Control
                as="textarea"
                rows={3}
                name="description"
                value={classForm.description}
                onChange={handleModalFieldChange}
                placeholder="Describe the class"
              />
            </Form.Group>
            <Form.Group className="mt-3" controlId="classAiGuidance">
              <Form.Label>Class AI Guidance</Form.Label>
              <Form.Control
                as="textarea"
                rows={4}
                name="ai_guidance"
                value={classForm.ai_guidance}
                onChange={handleModalFieldChange}
                placeholder={DEFAULT_CLASS_GUIDANCE}
              />
              <div className="d-flex align-items-center gap-2 mt-1">
                <Button
                  variant="link"
                  size="sm"
                  className="p-0"
                  onClick={() =>
                    setClassForm((prev) => ({ ...prev, ai_guidance: DEFAULT_CLASS_GUIDANCE }))
                  }
                  disabled={String(classForm.ai_guidance || '').trim().length > 0}
                >
                  Copy the default in to edit it
                </Button>
                {String(classForm.ai_guidance || '').trim().length > 0 ? (
                  <Button
                    variant="link"
                    size="sm"
                    className="p-0 text-muted"
                    onClick={() => setClassForm((prev) => ({ ...prev, ai_guidance: '' }))}
                  >
                    Clear (use system default)
                  </Button>
                ) : null}
              </div>
              <Form.Text className="text-muted">
                Sets the default AI feedback policy for all activities in this class. The grey text is
                the system default, which applies while this box is empty — copy it in if you want to
                edit it. Individual activities can refine this in their \aicodeguidance field.
              </Form.Text>
            </Form.Group>
            <Form.Group className="mt-3" controlId="classDemoMode">
              <Form.Check
                type="checkbox"
                name="demo_mode"
                checked={Boolean(classForm.demo_mode)}
                onChange={handleModalFieldChange}
                label="Demo mode"
              />
              <Form.Text className="text-muted">
                Demo classes use a demo code when you create instances and are labeled as demos in the instance list.
              </Form.Text>
            </Form.Group>
            {modalError ? <div className="text-danger mt-3">{modalError}</div> : null}
          </Modal.Body>
          <Modal.Footer>
            <Button type="button" variant="secondary" onClick={() => setShowClassModal(false)} disabled={isSaving}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={isSaving}>
              {classForm.id ? 'Save Changes' : 'Create Class'}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>
      <Modal show={!!confirmDelete} onHide={() => setConfirmDelete(null)} centered>
        <Modal.Header closeButton>
          <Modal.Title>Delete class?</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          Are you sure you want to delete <strong>{confirmDelete?.label}</strong>? This cannot be undone.
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={() => setConfirmDelete(null)}>Cancel</Button>
          <Button
            variant="danger"
            onClick={() => {
              const id = confirmDelete.id;
              setConfirmDelete(null);
              handleDelete(id);
            }}
          >
            Delete
          </Button>
        </Modal.Footer>
      </Modal>
    </Container>
  );
}
