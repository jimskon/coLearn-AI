import React, { useEffect, useState } from 'react';
import { useUser } from '../context/UserContext';
import { API_BASE_URL } from '../config';
import { endStudentView } from '../utils/studentView';
import '../styles/studentView.css';

/** Shown on every page while an instructor looks at a class as its test student. */
export default function StudentViewBar() {
  const { user } = useUser();
  const view = user?.student_view;
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!view) return undefined;
    document.body.classList.add('student-view');
    return () => document.body.classList.remove('student-view');
  }, [view]);

  if (!view) return null;
  const classPage = `/classes/${view.course_id}`;

  const exit = () => {
    endStudentView();
    const { pathname } = window.location;
    window.location.assign([classPage, `${classPage}/tests`].includes(pathname) ? pathname : classPage);
  };

  const startOver = async () => {
    if (!window.confirm('Start over as a new student? This deletes what the test student did in this class. Your students’ work is not touched.')) return;
    setClearing(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE_URL}/api/courses/${view.course_id}/test-work`, { method: 'DELETE', credentials: 'include' });
      if (!res.ok) throw new Error();
      window.location.assign(classPage);
    } catch {
      setError('That did not work. Try again.');
      setClearing(false);
    }
  };

  return (
    <div className="student-view-bar" role="region" aria-label="Viewing as a student">
      <span className="student-view-text">
        You are viewing <strong>{view.course_name}</strong> as a student. Nothing you do here counts.
        {error && <strong role="alert"> {error}</strong>}
      </span>
      <button type="button" onClick={startOver} disabled={clearing}>Start over</button>
      <button type="button" className="student-view-exit" onClick={exit}>Exit student view</button>
    </div>
  );
}
