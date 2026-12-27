import React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Dropdown } from 'react-bootstrap';
import { useUser } from '../../context/UserContext';
import { API_BASE_URL } from '../../config';
import { groupByTerm } from '../../utils/classPages';
import { menuLinks } from '../../utils/menuLinks';
import { studentViewLink } from '../../utils/studentView';
import './classPages.css';

const initials = (name) =>
  String(name || '?').split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join('').toUpperCase();

/** The bar at the top of the class pages: class switcher, tabs, and the user's menu. */
export default function ClassHeader({ course = null, courses = [], tabs = [], tab = '' }) {
  const { user, setUser } = useUser();
  const navigate = useNavigate();

  const logout = async () => {
    await fetch(`${API_BASE_URL}/api/auth/logout`, { method: 'POST', credentials: 'include' }).catch(() => {});
    setUser(null);
    navigate('/', { replace: true });
  };

  // An administrator can open a class that is not one of their own.
  const listed = course && !courses.some((c) => c.id === course.id) ? [course, ...courses] : courses;
  const kept = tabs.some((t) => t.id === tab) && tab !== 'activities' ? `/${tab}` : '';

  return (
    <header className="cp-header">
      <div className="cp-wide cp-bar">
        <Link to="/classes" className="cp-logo" title="All your classes">coLearn<span>-AI</span></Link>
        {course && (
          <>
            <select
              className="cp-switcher"
              aria-label="Class"
              value={course.id}
              onChange={(e) => navigate(`/classes/${e.target.value}${kept}`)}
            >
              {groupByTerm(listed).map((term) => (
                <optgroup key={term.key} label={term.label}>
                  {term.courses.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}{c.section ? ` · ${c.section}` : ''}</option>
                  ))}
                </optgroup>
              ))}
            </select>
            {course.my_role === 'instructor' && <span className="cp-role cp-role-staff">Instructor</span>}
          </>
        )}
        <div className="cp-grow" />
        {/* A plain link, so it can also be opened beside this page in a new tab. */}
        {course?.my_role === 'instructor' && (
          <a className="cp-btn cp-view-as" href={studentViewLink(course.id, tab)}>View as student</a>
        )}
        {user?.student_view && <span className="cp-muted cp-strong">{user.name}</span>}
        {!user?.student_view && <Dropdown align="end">
          <Dropdown.Toggle as="button" type="button" className="cp-user" id="class-user-menu">
            <span className="cp-avatar" aria-hidden="true">{initials(user?.name)}</span>
            <span className="cp-user-name">{user?.name}</span>
          </Dropdown.Toggle>
          <Dropdown.Menu>
            <Dropdown.Item as={Link} to="/classes">All your classes</Dropdown.Item>
            <Dropdown.Divider />
            {menuLinks(user).map((l) => (
              <Dropdown.Item key={l.to} as={Link} to={l.to}>{l.label}</Dropdown.Item>
            ))}
            <Dropdown.Divider />
            <Dropdown.Item as="button" type="button" onClick={logout}>Log out</Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown>}
      </div>
      {course && (
        <nav className="cp-wide cp-tabs" aria-label="Class sections">
          {tabs.map((t) => (
            <Link
              key={t.id}
              to={`/classes/${course.id}${t.id === 'activities' ? '' : `/${t.id}`}`}
              className={t.id === tab ? 'cp-tab cp-tab-on' : 'cp-tab'}
              aria-current={t.id === tab ? 'page' : undefined}
            >
              {t.label}
              {t.badge ? <span className="cp-badge">{t.badge}</span> : null}
            </Link>
          ))}
        </nav>
      )}
    </header>
  );
}
