import { useCallback, useEffect, useState } from 'react';
import { API_BASE_URL } from '../config';

const REFRESH_MS = 10000;

/**
 * The AI model of a course's activity and what the AI has used so far.
 * With `live`, it reloads every 10 seconds. `data` stays null when the user may
 * not see it.
 */
export default function useAiModel(courseId, activityId, { live = false, enabled = true } = {}) {
  const [data, setData] = useState(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null); // { ok, text }
  const url = `${API_BASE_URL}/api/ai-models/${courseId}/${activityId}`;

  useEffect(() => {
    if (!enabled || !courseId || !activityId) return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) return;
        const body = await res.json();
        if (!cancelled) setData(body);
      } catch {
        // Keep what is shown; the next refresh tries again.
      }
    };
    load();
    const timer = live ? setInterval(load, REFRESH_MS) : null;
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [url, courseId, activityId, live, enabled]);

  const choose = useCallback(async (model) => {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ model }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || 'Could not save the AI model.');
      setData(body);
      setMessage({ ok: true, text: 'Saved. Every group uses it from its next check.' });
    } catch (err) {
      setMessage({ ok: false, text: err?.message || 'Could not save the AI model.' });
    } finally {
      setSaving(false);
    }
  }, [url]);

  return { data, saving, message, choose };
}
