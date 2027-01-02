import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE_URL } from '../../config';
import { shouldMoveOn } from '../../utils/coaching';

const TICK_MS = 10 * 1000;
const LOOK_MS = 2 * 1000;
const CHECK_TIMEOUT_MS = 60 * 1000;

const post = (path, body, signal) => fetch(`${API_BASE_URL}/api/coaching/${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  credentials: 'include',
  body: JSON.stringify(body),
  signal,
});

/**
 * What the group was told about each question group, and the clock that decides
 * when it may go on. The server keeps both; this page reports activity.
 *
 *   show      a real run, not a test, lab or sandbox: load and follow the replies
 *   tick      a student's page: keep the server's clock
 *   groupNum  the current question group (1-based), or null when it has no questions
 *   plan      its share of the section (utils/coaching.js sectionPlan)
 *   autoMoveOn  the active student's page: calls onTimeUp when the extra time is used
 */
export default function useCoaching({ instanceId, socket, show, tick, groupNum, plan, autoMoveOn, busy, onTimeUp }) {
  const [states, setStates] = useState({}); // by groupNum
  const checksRef = useRef(0);        // a tick answered after a newer check is old news
  const lastInputRef = useRef(0);
  const blankAskedRef = useRef({});   // by groupNum: when the group was asked to fill in a blank
  const lastTryRef = useRef(0);

  const applyState = useCallback((state) => {
    if (state?.groupNum) setStates((prev) => ({ ...prev, [state.groupNum]: state }));
  }, []);

  // Everything said so far, also for a page that was just opened or reconnected.
  useEffect(() => {
    if (!show || !instanceId) return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/coaching/${instanceId}`, { credentials: 'include' });
        if (!res.ok) return;
        const { groups = [] } = await res.json();
        if (!cancelled) setStates(Object.fromEntries(groups.map((state) => [state.groupNum, state])));
      } catch {
        // The next update brings the current reply.
      }
    };
    load();
    const onUpdate = (msg) => {
      if (String(msg?.instanceId) === String(instanceId)) applyState(msg.state);
    };
    socket?.on('coaching:update', onUpdate);
    socket?.on('connect', load);
    return () => {
      cancelled = true;
      socket?.off('coaching:update', onUpdate);
      socket?.off('connect', load);
    };
  }, [show, instanceId, socket, applyState]);

  useEffect(() => {
    if (!tick) return undefined;
    const onInput = () => { lastInputRef.current = Date.now(); };
    const events = ['input', 'keydown', 'pointerdown', 'colearn:activity'];
    events.forEach((name) => window.addEventListener(name, onInput, true));
    return () => events.forEach((name) => window.removeEventListener(name, onInput, true));
  }, [tick]);

  const planKey = JSON.stringify(plan || null);
  useEffect(() => {
    if (!tick || !instanceId || !groupNum) return undefined;
    let cancelled = false;
    let sentAt = 0;
    const send = async () => {
      const active = lastInputRef.current > sentAt;
      const checks = checksRef.current;
      sentAt = Date.now();
      try {
        const res = await post(`${instanceId}/tick`, { groupNum, plan: JSON.parse(planKey), active });
        if (!res.ok || cancelled) return;
        const { state } = await res.json();
        if (!cancelled && checks === checksRef.current) applyState(state);
      } catch {
        // Missed ticks are made up by the next one.
      }
    };
    send();
    const timer = setInterval(send, TICK_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [tick, instanceId, groupNum, planKey, applyState]);

  const current = groupNum ? states[groupNum] : null;
  const lookRef = useRef(null);
  lookRef.current = () => {
    const now = Date.now();
    if (!shouldMoveOn({
      stage: current?.stage, finished: current?.finished, busy, now, lastInputAt: lastInputRef.current,
      blankAskedAt: blankAskedRef.current[groupNum], lastTryAt: lastTryRef.current,
    })) return;
    lastTryRef.current = now;
    onTimeUp();
  };
  useEffect(() => {
    if (!autoMoveOn || !groupNum) return undefined;
    const timer = setInterval(() => lookRef.current(), LOOK_MS);
    return () => clearInterval(timer);
  }, [autoMoveOn, groupNum]);

  /**
   * Send the group's answers. Returns the server's result, or null when it could
   * not be reached (the group may still go on). Throws when it was refused.
   */
  const check = useCallback(async (body, { preview = false } = {}) => {
    checksRef.current += 1;
    let res;
    try {
      res = await post(preview ? 'preview' : `${instanceId}/check`, body, AbortSignal.timeout(CHECK_TIMEOUT_MS));
      if (res.ok) {
        const result = await res.json();
        checksRef.current += 1;
        applyState(result.state);
        return result;
      }
    } catch (err) {
      console.error('[coaching] check failed:', err);
      return null;
    }
    if (res.status >= 500) return null;
    const { error } = await res.json().catch(() => ({}));
    throw new Error(error || 'Your answers could not be sent.');
  }, [instanceId, applyState]);

  /** True when the group must first be asked to fill in a blank answer before leaving. */
  const askForBlank = useCallback((num) => {
    if (blankAskedRef.current[num]) return false;
    blankAskedRef.current[num] = Date.now();
    return true;
  }, []);

  return { states, check, applyState, askForBlank };
}
