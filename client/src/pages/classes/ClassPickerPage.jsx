import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Alert, Spinner } from 'react-bootstrap';
import { useUser } from '../../context/UserContext';
import { API_BASE_URL } from '../../config';
import { groupByTerm, lastClass } from '../../utils/classPages';
import ClassHeader from './ClassHeader';

function ClassCard({ course }) {
  const staff = course.my_role === 'instructor';
  return (
    <Link to={`/classes/${course.id}`} className="cp-class-card">
      <div className="cp-row">
        <span className="cp-muted cp-strong cp-grow">
          {course.section ? `Section ${course.section}` : course.class_name}
        </span>
        <span className={`cp-role ${staff ? 'cp-role-staff' : 'cp-role-student'}`}>{staff ? 'Instructor' : 'Student'}</span>
      </div>
      <div className="cp-class-name">{course.name}</div>
      <div className="cp-muted">
        {staff
          ? `${course.student_count} student${course.student_count === 1 ? '' : 's'} · join code ${course.code}`
          : course.instructor_name ? `Taught by ${course.instructor_name}` : ''}
      </div>
      {staff && (
        <div className={`cp-class-foot ${course.to_review ? 'cp-attention' : 'cp-muted'}`}>
          {course.to_review ? `${course.to_review} submission${course.to_review === 1 ? '' : 's'} to review` : 'Nothing to review'}
        </div>
      )}
    </Link>
  );
}

/** Everyone's first page: pick a class, or join one with its code. */
export default function ClassPickerPage() {
  const { user, loading: userLoading } = useUser();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [courses, setCourses] = useState(null);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const [joinError, setJoinError] = useState('');
  const [joining, setJoining] = useState(false);
  const [showPast, setShowPast] = useState(false);
  const reopen = params.get('open') === 'last';
  const userId = user?.id;

  useEffect(() => {
    if (userLoading) return undefined;
    if (!userId) {
      navigate('/?next=/classes', { replace: true });
      return undefined;
    }
    let stale = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/courses/mine`, { credentials: 'include' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const rows = await res.json();
        if (stale) return;
        const last = reopen ? lastClass(userId) : null;
        if (last && rows.some((c) => c.id === last.id)) navigate(`/classes/${last.id}`, { replace: true });
        else setCourses(rows);
      } catch (err) {
        console.error('Failed to load classes:', err);
        if (!stale) setError('Your classes could not be loaded. Reload the page to try again.');
      }
    })();
    return () => { stale = true; };
  }, [navigate, reopen, userId, userLoading]);

  const join = async (e) => {
    e.preventDefault();
    if (!code.trim()) return;
    setJoining(true);
    setJoinError('');
    try {
      const res = await fetch(`${API_BASE_URL}/api/courses/enroll-by-code`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, code: code.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.newCourse?.id) throw new Error(data.error || 'That did not work. Try again.');
      navigate(`/classes/${data.newCourse.id}`);
    } catch (err) {
      setJoinError(err.message);
      setJoining(false);
    }
  };

  const [current, ...past] = groupByTerm(courses || []);
  const pastCount = past.reduce((n, term) => n + term.courses.length, 0);

  return (
    <div className="cp-page">
      <ClassHeader />
      <main className="cp-wide cp-picker">
        <div className="cp-picker-top">
          <div className="cp-grow">
            <h1 className="cp-title">Your classes</h1>
            <p className="cp-muted">Pick a class. Everything after this belongs to that class.</p>
          </div>
          {!user?.student_view && <form className="cp-join" onSubmit={join}>
            <label htmlFor="join-code">Join a class</label>
            <div className="cp-row">
              <input id="join-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Class code" autoComplete="off" />
              <button type="submit" className="cp-btn" disabled={joining}>Join</button>
            </div>
            {joinError && <div className="cp-error" role="alert">{joinError}</div>}
          </form>}
        </div>

        {error && <Alert variant="danger">{error}</Alert>}
        {!courses && !error && <Spinner animation="border" role="status" aria-label="Loading your classes" />}
        {courses?.length === 0 && (
          <p className="cp-empty">You are not in any class yet. Type the code your instructor gave you under “Join a class”.</p>
        )}

        {current && (
          <section>
            <h2 className="cp-label">{current.label}</h2>
            <div className="cp-class-grid">{current.courses.map((c) => <ClassCard key={c.id} course={c} />)}</div>
          </section>
        )}
        {pastCount > 0 && (
          <section>
            <button type="button" className="cp-label cp-fold" aria-expanded={showPast} onClick={() => setShowPast(!showPast)}>
              <span aria-hidden="true" className={showPast ? 'cp-chevron cp-chevron-open' : 'cp-chevron'}>›</span>
              Past terms · {pastCount} class{pastCount === 1 ? '' : 'es'}
            </button>
            {showPast && (
              <div className="cp-list">
                {past.flatMap((term) => term.courses.map((c) => (
                  <Link key={c.id} to={`/classes/${c.id}`} className="cp-list-row">
                    <span className="cp-strong cp-term">{term.label}</span>
                    <span className="cp-grow">{c.name}{c.section ? ` · Section ${c.section}` : ''}</span>
                    <span className="cp-muted">{c.my_role === 'instructor' ? 'Instructor' : 'Student'}</span>
                  </Link>
                )))}
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
