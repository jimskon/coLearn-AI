// GroupSetupPage.jsx

import React, { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Container, Row, Col, Button, Form, Card } from 'react-bootstrap';
import { API_BASE_URL } from '../config';
import AiModelBar from '../components/AiModelBar';
import useAiModel from '../hooks/useAiModel';
import { normalizeDbDatetime, utcToLocalInputValue, formatLocalDateTime } from '../utils/time';


export default function GroupSetupPage() {
  const { courseId, activityId } = useParams();
  const [activityTitle, setActivityTitle] = useState('');
  const [instanceName, setInstanceName] = useState('');
  const navigate = useNavigate();

  const [students, setStudents] = useState([]);
  const [selected, setSelected] = useState({});
  const [groups, setGroups] = useState([]);

  const [groupSize, setGroupSize] = useState(4);
  const [useRoles, setUseRoles] = useState(true);
  const [showGroupOptions, setShowGroupOptions] = useState(false);

  // NEW: test-related state
  const [isTest, setIsTest] = useState(false);
  const [isAssignment, setIsAssignment] = useState(false);
  const [testStartAt, setTestStartAt] = useState('');          // datetime-local string
  const [testDurationMinutes, setTestDurationMinutes] = useState(30);
  const [lockedBeforeStart, setLockedBeforeStart] = useState(true);
  const [lockedAfterEnd, setLockedAfterEnd] = useState(true);
  const [focusEnforcement, setFocusEnforcement] = useState(false);
  const [assignmentDueAt, setAssignmentDueAt] = useState('');

  const [activities, setActivities] = useState([]);
  const [cloneFromActivityId, setCloneFromActivityId] = useState('');
  const ai = useAiModel(courseId, activityId, { enabled: !isTest && !isAssignment });
  const isIndividualLabSetup = isAssignment && groupSize === 1 && !useRoles;


  useEffect(() => {
    if (isTest || isAssignment) return; // no cloning for individual activities

    fetch(`${API_BASE_URL}/api/courses/${courseId}/activities`, { credentials: 'include' })
      .then(r => r.json())
      .then(d => setActivities(Array.isArray(d) ? d : []))
      .catch(err => console.error('❌ Failed to load course activities:', err));
  }, [courseId, isTest, isAssignment]);

  const handleCloneGroups = async () => {
    if (!cloneFromActivityId) return;

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/courses/${courseId}/activities/${cloneFromActivityId}/groups-config`,
        { credentials: 'include' }
      );
      const data = await res.json();
      if (!res.ok) {
        alert(data.error || 'Failed to load groups');
        return;
      }
      setGroups(data.groups || []);
    } catch (err) {
      console.error('❌ clone groups failed:', err);
      alert('Failed to clone groups');
    }
  };


  // Load students
  useEffect(() => {
    fetch(`${API_BASE_URL}/api/courses/${courseId}/students`, { credentials: 'include' })

      .then(res => res.json())
      .then(data => {
        const loaded = Array.isArray(data) ? data : data.students;
        setStudents(loaded || []);

        // Initialize all students with role 'student' as selected
        const defaultSelected = {};
        (loaded || []).forEach(student => {
          defaultSelected[student.id] = student.role === 'student';
        });
        setSelected(defaultSelected);
      })
      .catch(err => console.error('❌ Failed to load students:', err));
  }, [courseId, activityId]);

  // Start from what the class's schedule says.
  useEffect(() => {
    fetch(`${API_BASE_URL}/api/courses/${courseId}/activities/${activityId}/settings`, { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((item) => {
        if (item?.opens_at) setTestStartAt((now) => now || utcToLocalInputValue(item.opens_at));
        if (item?.minutes) setTestDurationMinutes(item.minutes);
        if (item?.due_at) setAssignmentDueAt((now) => now || utcToLocalInputValue(item.due_at));
      })
      .catch(() => {});
  }, [courseId, activityId]);

  // Instance name, shown under the heading.
  useEffect(() => {
    fetch(`${API_BASE_URL}/api/courses/${courseId}/info`, { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((c) => setInstanceName(c?.name || ''))
      .catch(() => {});
  }, [courseId]);

  // NEW: load activity meta and inspect sheet for \test
  useEffect(() => {
    async function fetchActivity() {
      try {
        const res = await fetch(`${API_BASE_URL}/api/activities/${activityId}`, {
          credentials: 'include'
        });

        if (!res.ok) return;

        const data = await res.json();
        setActivityTitle(data.title || data.name || '');

        const nextType = data.activity_type || (data.is_test === 1 ? 'test' : 'group');
        setIsTest(nextType === 'test');
        setIsAssignment(nextType === 'assignment');
        setShowGroupOptions(false);
      } catch (err) {
        console.error('❌ Failed to load activity meta:', err);
      }
    }

    if (activityId) fetchActivity();
  }, [activityId]);



  // Tests are fixed individual attempts; assignment setup starts with individual defaults.
  useEffect(() => {
    if (isTest || isAssignment) {
      setGroupSize(1);
      setUseRoles(false);
    }
  }, [isTest, isAssignment]);

  const toggleSelect = (id) => {
    setSelected(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const generateGroups = () => {
    const present = isAssignment
      ? students.filter((student) => student.role === 'student')
      : students.filter(s => selected[s.id]);
    const shuffled = [...present].sort(() => Math.random() - 0.5);

    if (shuffled.length === 0) {
      setGroups([]);
      return;
    }

    const size = Math.min(Math.max(groupSize, 1), 5); // clamp 1–5

    // Split into groups of chosen size
    const rawGroups = [];
    for (let i = 0; i < shuffled.length; i += size) {
      rawGroups.push(shuffled.slice(i, i + size));
    }

    // Keep your special merge behavior ONLY for size 4 (your previous logic)
    if (size === 4 && rawGroups.length > 0) {
      const lastGroup = rawGroups[rawGroups.length - 1];

      if (lastGroup.length === 1 && rawGroups.length >= 3) {
        const merged = rawGroups.splice(-3).flat();
        rawGroups.push(
          merged.slice(0, 3),
          merged.slice(3, 6),
          merged.slice(6)
        );
      } else if (lastGroup.length === 2 && rawGroups.length >= 2) {
        const merged = rawGroups.splice(-2).flat();
        rawGroups.push(
          merged.slice(0, 3),
          merged.slice(3)
        );
      }
    }

    if (size === 3 && rawGroups.length >= 2) {
      const last = rawGroups[rawGroups.length - 1];

      // If we ended with a single student (e.g., 25 → …, 3, 1)
      if (last.length === 1) {
        const one = rawGroups.pop();      // [1]
        const three = rawGroups.pop();    // [3]

        const merged = [...three, ...one]; // total 4
        rawGroups.push(merged.slice(0, 2));
        rawGroups.push(merged.slice(2, 4));
      }
    }
    const rolePriority = ['facilitator', 'analyst', 'qc', 'spokesperson'];

    const finalGroups = rawGroups.map(group => {
      const gSize = group.length;

      const members = group.map((student, index) => {
        let role = null; // default: no role

        if (useRoles) {
          if (gSize < 4) {
            // Fill roles in priority order for however many students there are
            role = rolePriority[index] || null;
          } else if (gSize === 4) {
            role = rolePriority[index] || null;
          } else {
            // gSize === 5: first 4 get roles, 5th gets none
            role = index < 4 ? rolePriority[index] : null;
          }
        }

        return {
          student_id: student.id,
          role
        };
      });

      return { members };
    });

    console.log('🧩 Generated groups:', finalGroups);
    setGroups(finalGroups);
  };

  const handleSaveGroups = async () => {
    // TEST: no groups, no cloning; one instance per selected student
    if (isTest) {
      const selectedStudentIds = students
        .filter(s => selected[s.id] && s.role === 'student')
        .map(s => s.id);

      if (selectedStudentIds.length === 0) {
        alert('Select at least one student.');
        return;
      }
      if (!testStartAt) {
        alert('Please set the test start date and time.');
        return;
      }
      if (!testDurationMinutes || testDurationMinutes <= 0) {
        alert('Please set a positive time limit in minutes.');
        return;
      }

      const testStartAtUtc = new Date(testStartAt).toISOString();

      try {
        const res = await fetch(`${API_BASE_URL}/api/activity-instances/setup-groups`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            activityId: Number(activityId),
            courseId: Number(courseId),

            // ✅ test path
            selectedStudentIds,
            testStartAt: testStartAtUtc,
            testDurationMinutes: Number(testDurationMinutes),
            lockedBeforeStart: !!lockedBeforeStart,
            lockedAfterEnd: !!lockedAfterEnd,
            focusEnforcement: !!focusEnforcement,
          })
        });

        const data = await res.json();
        if (!res.ok) {
          alert(`❌ Error: ${data.error || 'Failed to save test settings'}`);
          return;
        }

        alert('✅ Test instances created.');
        navigate(`/view-groups/${courseId}/${activityId}`);
      } catch (err) {
        console.error('❌ Save test failed:', err);
        alert('❌ Failed to save test.');
      }
      return;
    }

    // Assignment default: everyone receives an individual, no-role workspace.
    // Collaborative assignments still use the normal generated groups below.
    if (isAssignment && !showGroupOptions && groups.length === 0) {
      const assignmentGroups = students
        .filter((student) => student.role === 'student')
        .map((student) => ({
          members: [{ student_id: student.id, role: null }],
        }));

      if (!assignmentGroups.length) {
        alert('There are no enrolled students to activate for this assignment.');
        return;
      }

      try {
        const res = await fetch(`${API_BASE_URL}/api/activity-instances/setup-groups`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            activityId: Number(activityId),
            courseId: Number(courseId),
            groups: assignmentGroups,
            assignmentDueAt: assignmentDueAt ? new Date(assignmentDueAt).toISOString() : null,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          alert(`❌ Error: ${data.error || 'Failed to activate assignment'}`);
          return;
        }
        alert('✅ Assignment activated for all enrolled students.');
        navigate(`/view-groups/${courseId}/${activityId}`);
      } catch (err) {
        console.error('❌ Assignment activation failed:', err);
        alert('❌ Failed to activate assignment.');
      }
      return;
    }

    // NON-TEST: normal group workflow
    if (!groups || groups.length === 0) {
      alert('Generate groups first.');
      return;
    }

    try {
      const res = await fetch(`${API_BASE_URL}/api/activity-instances/setup-groups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          activityId: Number(activityId),
          courseId: Number(courseId),
          groups,
          assignmentDueAt: isAssignment && assignmentDueAt ? new Date(assignmentDueAt).toISOString() : null,
        })
      });

      const data = await res.json();
      if (!res.ok) {
        alert(`❌ Error: ${data.error || 'Failed to save groups'}`);
        return;
      }

      alert('✅ Groups saved successfully.');
      if (isTest) {
        navigate(`/view-tests/${courseId}/${activityId}`);
      } else {
        navigate(`/view-groups/${courseId}/${activityId}`);
      }
    } catch (err) {
      console.error('❌ Save groups failed:', err);
      alert('❌ Failed to save groups.');
    }
  };

  return (
    <Container className="mt-4">
      <h2>
        {isTest ? 'Test Setup' : isAssignment ? 'Lab Setup' : 'Group Setup'}
        {activityTitle ? `: ${activityTitle}` : ''}
      </h2>
      {instanceName && <div className="text-muted mb-2">Instance: {instanceName}</div>}


      {isTest && (
        <p className="text-muted">
          This activity is marked as a <strong>test</strong>.
          Each selected student will receive an individual timed instance.
        </p>
      )}

      {isAssignment && (
        <p className="text-muted">
          This activity is a <strong>lab assignment</strong>. It starts with group size 1 and no roles. Use group setup below when the lab is collaborative.
        </p>
      )}


      {!isTest && !isAssignment && ai.data ? (
        <div className="mb-3">
          <AiModelBar ai={ai} />
          {ai.data.canChange ? (
            <div className="small text-muted mt-1">
              Gives groups their feedback in this activity. You can change it during class on View Groups.
            </div>
          ) : null}
        </div>
      ) : null}

      {!isAssignment && (
        <>
          <h5>Select Present Students:</h5>
          <Row>
            {Array.isArray(students) && students.length > 0 ? (
              students.map(s => (
                <Col md={3} key={s.id} className="mb-2">
                  <Form.Check
                    type="checkbox"
                    label={s.role === 'student' ? s.name : `${s.name} (${s.role})`}
                    checked={!!selected[s.id]}
                    onChange={() => toggleSelect(s.id)}
                  />
                </Col>
              ))
            ) : (
              <p>No students have joined this instance.</p>
            )}
          </Row>
        </>
      )}

      {/* Controls */}
      <Row className="mt-3">
        {!isTest && (!isAssignment || showGroupOptions) && (
          <Col md={3}>
            <Form.Label>Group Size</Form.Label>
            <Form.Select
              value={groupSize}
              onChange={(e) => setGroupSize(Number(e.target.value))}
            >
              {[1, 2, 3, 4, 5].map(size => (
                <option key={size} value={size}>{size}</option>
              ))}
            </Form.Select>
          </Col>
        )}

        {!isTest && (!isAssignment || showGroupOptions) && (
          <Col md={3} className="d-flex align-items-end">
            <Form.Check
              type="checkbox"
              id="use-roles"
              label="Assign roles to group members"
              checked={useRoles}
              onChange={(e) => setUseRoles(e.target.checked)}
            />
          </Col>
        )}

        {/* Test timing controls */}
        {isTest && (
          <>
            <Col md={3}>
              <Form.Label>Test start date &amp; time</Form.Label>
              <Form.Control
                type="datetime-local"
                value={testStartAt}
                onChange={(e) => setTestStartAt(e.target.value)}
              />
            </Col>
            <Col md={3}>
              <Form.Label>Time limit (minutes)</Form.Label>
              <Form.Control
                type="number"
                min={1}
                value={testDurationMinutes}
                onChange={(e) => setTestDurationMinutes(Number(e.target.value) || 0)}
              />
            </Col>
            <Col md={3} className="d-flex align-items-end">
              <Form.Check
                type="checkbox"
                id="locked-before-start"
                label="Lock before start time"
                checked={lockedBeforeStart}
                onChange={(e) => setLockedBeforeStart(e.target.checked)}
              />
            </Col>
            <Col md={3} className="d-flex align-items-end">
              <Form.Check
                type="checkbox"
                id="locked-after-end"
                label="Lock after end of test"
                checked={lockedAfterEnd}
                onChange={(e) => setLockedAfterEnd(e.target.checked)}
              />
            </Col>
            <Col md={12}>
              <Form.Check
                type="checkbox"
                id="focus-enforcement"
                label="Submit the test if the student leaves the test window twice"
                checked={focusEnforcement}
                onChange={(e) => setFocusEnforcement(e.target.checked)}
              />
              <Form.Text muted>
                The first time is recorded and shows a warning. The second time submits the test.
              </Form.Text>
            </Col>
          </>
        )}
        {isAssignment && (
          <Col md={4}>
            <Form.Label>Due date &amp; time <span className="text-muted">(optional)</span></Form.Label>
            <Form.Control
              type="datetime-local"
              value={assignmentDueAt}
              onChange={(e) => setAssignmentDueAt(e.target.value)}
            />
            <Form.Text muted>
              Students may still submit afterward; those submissions are marked late.
            </Form.Text>
          </Col>
        )}
      </Row>
      {isAssignment && !showGroupOptions && (
        <Button
          variant="outline-primary"
          className="mt-3"
          onClick={() => setShowGroupOptions(true)}
        >
          Configure Groups
        </Button>
      )}

      {!isTest && (!isAssignment || showGroupOptions) && (<Row className="mt-3">
        <Col md={6}>
          <Form.Label>Clone groups from another activity in this instance</Form.Label>
          <Form.Select
            value={cloneFromActivityId}
            onChange={(e) => setCloneFromActivityId(e.target.value)}
          >
            <option value="">-- Select an activity --</option>
            {activities
              .filter(a => a.has_groups && a.activity_id !== Number(activityId))
              .map(a => (
                <option key={a.activity_id} value={a.activity_id}>
                  {a.title || a.activity_name || `Activity ${a.activity_id}`}
                </option>
              ))}
          </Form.Select>
        </Col>
        <Col md="auto" className="d-flex align-items-end">
          <Button
            variant="secondary"
            disabled={!cloneFromActivityId}
            onClick={handleCloneGroups}
          >
            Clone Groups
          </Button>
        </Col>
      </Row>
      )}

      {!isTest && (!isAssignment || showGroupOptions) && (
        <>
          <Button className="mt-3" onClick={generateGroups}>
            {isIndividualLabSetup ? 'Generate Individual Lab Workspaces' : 'Generate Groups'}
          </Button>

          {groups.length > 0 && (
            <>
              <h5 className="mt-4">{isIndividualLabSetup ? 'Individual Lab Workspaces:' : 'Generated Groups:'}</h5>
              {groups.map((group, idx) => (
                <Card key={idx} className="mb-3">
                  <Card.Header>{isIndividualLabSetup ? `Student workspace ${idx + 1}` : `Group ${idx + 1}`}</Card.Header>
                  <Card.Body>
                    <ul>
                      {Array.isArray(group.members) && group.members.length > 0 ? (
                        group.members.map((m, i) => {
                          const student = students.find(s => s.id === m.student_id);
                          const name = student?.name || 'Unknown';
                          return <li key={i}>{m.role ? `${m.role}: ${name}` : name}</li>;
                        })
                      ) : (
                        <li>No members in this group.</li>
                      )}
                    </ul>
                  </Card.Body>
                </Card>
              ))}
            </>
          )}
        </>
      )}
      <Button className="mt-3" onClick={handleSaveGroups}>
        {isAssignment && !showGroupOptions && groups.length === 0 ? 'Activate Assignment' : 'Save'}
      </Button>
    </Container>
  );
}
