import { useEffect, useMemo, useState } from 'react';
import { useUser } from '../context/UserContext';
import { API_BASE_URL } from '../config';

/**
 * The signed-in user as this run sees them. Someone with a student's account
 * who helps teach the run's class is one of its instructors here. `loading`
 * until that is known.
 */
export default function useRunViewer(instanceId) {
  const { user, loading } = useUser();
  const [part, setPart] = useState({ run: null, role: null });
  const ask = !loading && user?.role === 'student' && !user.student_view;
  const userId = user?.id;

  useEffect(() => {
    if (!ask) return undefined;
    let stale = false;
    const know = (role) => { if (!stale) setPart({ run: instanceId, userId, role }); };
    fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/my-role`, { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : {}))
      .then(({ role }) => know(role), () => know(null)); // the page then reports what is wrong
    return () => { stale = true; };
  }, [ask, instanceId, userId]);

  const known = part.run === instanceId && part.userId === userId;
  const helps = ask && known && ['co-instructor', 'ta'].includes(part.role);
  const viewer = useMemo(() => (helps ? { ...user, role: 'instructor' } : user), [helps, user]);
  return { user: viewer, loading: loading || (ask && !known) };
}
