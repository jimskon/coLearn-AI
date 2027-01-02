import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';

import { studentView } from '../../utils/studentView';
import { API_BASE_URL } from '../../config';

// How often to try again after the server refused or ended the connection.
const LIVE_RETRY_MS = 10000;

export default function useRunActivitySync({
  enableLiveSync = true,
  instanceId,
  user,
  groups,
  waitingForQuestions = false,
  canPollActiveStudent,
  canSendHeartbeat,
  progressStatus,
  currentTimedSection,
  setActivity,
  activeStudentId,
  setActiveStudentId,
  setExistingAnswers,
  setTextFeedbackShown,
  setCodeFeedbackShown,
  setFollowupsShown,
  findQuestionBlockByQid,
  dirtyKeysRef,
  onRejoined,
}) {
  const [socket, setSocket] = useState(null);
  // True once the server says this page's login is gone (it restarted, or the
  // user logged out or switched accounts in another tab).
  const [signedOut, setSignedOut] = useState(false);
  const [isDemoGuest, setIsDemoGuest] = useState(false);
  const activeStudentIdRef = useRef(null);
  const userId = user?.id ?? null;

  const onRejoinedRef = useRef(onRejoined);
  useEffect(() => {
    onRejoinedRef.current = onRejoined;
  });

  useEffect(() => {
    activeStudentIdRef.current = activeStudentId;
  }, [activeStudentId]);

  useEffect(() => {
    if (!enableLiveSync || !userId) {
      setSocket(null);
      setSignedOut(false);
      return undefined;
    }

    // An empty API_BASE_URL means same-origin; socket.io only falls back to
    // the page's host for undefined, not ''.
    const s = io(API_BASE_URL || undefined, {
      transports: ['websocket'],
      withCredentials: true,
      auth: { studentView: studentView() },
    });

    // socket.io reconnects by itself after network trouble, but not when the
    // server refuses or ends the connection. Keep trying: each attempt sends
    // the current login cookie, so logging in again in another tab is enough.
    let retryTimer = null;
    const cancelRetry = () => {
      clearTimeout(retryTimer);
      retryTimer = null;
    };
    const retryLater = () => {
      cancelRetry();
      retryTimer = setTimeout(retryNow, LIVE_RETRY_MS);
    };
    const retryNow = () => {
      if (!retryTimer) return;
      cancelRetry();
      s.connect();
    };

    s.on('connect', cancelRetry);
    s.on('connect_error', (err) => {
      if (s.active) return;
      if (err?.data?.code === 'signed-out') setSignedOut(true);
      retryLater();
    });
    s.on('disconnect', (reason) => {
      if (reason !== 'io server disconnect') return;
      retryLater();
      retryNow();
    });
    window.addEventListener('focus', retryNow);

    setSocket(s);

    return () => {
      cancelRetry();
      window.removeEventListener('focus', retryNow);
      s.disconnect();
    };
  }, [enableLiveSync, userId]);

  useEffect(() => {
    if (!socket || !instanceId) return;

    let joinedBefore = false;
    const join = () => {
      socket.emit('instance:join', { instanceId }, (reply) => {
        if (!reply?.ok) {
          if (reply?.code !== 'superseded') console.warn('[RUN] Live updates refused:', reply?.code);
          return;
        }
        // Someone else's login: leave the page as it was for its own user.
        const sameUser = String(reply.userId) === String(userId);
        setSignedOut(!sameUser);
        if (!sameUser) return;
        setIsDemoGuest(!!reply.demoGuest);
        if (joinedBefore) onRejoinedRef.current?.();
        joinedBefore = true;
      });
    };

    // The server forgets who joined when a connection drops. socket.io queues
    // what is sent while offline, so asking again right at the disconnect puts
    // the join ahead of anything typed before the connection is back.
    join();
    socket.on('disconnect', join);

    return () => {
      socket.off('disconnect', join);
      socket.emit('instance:leave', { instanceId });
    };
  }, [socket, instanceId, userId]);

  useEffect(() => {
    if (!socket) return;

    function onInstanceState(msg) {
      const msgId = msg?.instanceId;
      const patch = msg?.patch;

      if (String(msgId) !== String(instanceId)) return;
      if (!patch || typeof patch !== 'object') return;

      setActivity((prev) => (prev ? { ...prev, ...patch } : prev));

      if (Object.prototype.hasOwnProperty.call(patch, 'activeStudentId')) {
        setActiveStudentId(patch.activeStudentId != null ? Number(patch.activeStudentId) : null);
      }
    }

    socket.on('instance:state', onInstanceState);
    return () => socket.off('instance:state', onInstanceState);
  }, [socket, instanceId, setActivity, setActiveStudentId]);

  useEffect(() => {
    if (!canPollActiveStudent) return;
    const interval = setInterval(async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/active-student`, {
          credentials: 'include',
        });
        const data = await res.json();

        if (Object.prototype.hasOwnProperty.call(data || {}, 'activeStudentId')) {
          const rawId = data.activeStudentId;
          const nextId =
            rawId != null && Number.isFinite(Number(rawId)) && Number(rawId) > 0
              ? Number(rawId)
              : null;

          if (nextId !== activeStudentIdRef.current) {
            setActiveStudentId(nextId);
          }
        }
      } catch { }
    }, 5000);

    return () => clearInterval(interval);
  }, [instanceId, canPollActiveStudent, setActiveStudentId]);

  useEffect(() => {
    if (!canSendHeartbeat) return;
    if (String(progressStatus || '').toLowerCase() === 'completed') return;
    const sendHeartbeat = async () => {
      if (!user?.id || !instanceId || !Array.isArray(groups)) return;
      // Someone waiting for a test to start is here too.
      if (groups.length === 0 && !waitingForQuestions) return;
      try {
        await fetch(
          `${API_BASE_URL}/api/activity-instances/${instanceId}/heartbeat`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              userId: user.id,
              sectionTimerKey: currentTimedSection?.key || null,
              sectionTimerDurationMinutes: currentTimedSection?.minutes || null,
            }),
          }
        );
      } catch { }
    };
    sendHeartbeat();
    const interval = setInterval(sendHeartbeat, 20000);

    // Tell the server the page is going away (tab closed, navigation, reload).
    // The server marks this student absent shortly after unless the page checks
    // in again, so a reload keeps the turn but a closed tab hands it on quickly.
    const sendLeave = () => {
      try {
        const url = `${API_BASE_URL}/api/activity-instances/${instanceId}/leave`;
        // A beacon cannot say that it comes from a student view.
        if (studentView()) fetch(url, { method: 'POST', credentials: 'include', keepalive: true }).catch(() => {});
        else navigator.sendBeacon?.(url);
      } catch { }
    };
    window.addEventListener('pagehide', sendLeave);

    // Forward content-free activity signals (code runs, Local Sandbox work)
    // for the research timeline, throttled per kind.
    const minGapMs = { run: 2000, sandbox: 10000 };
    const lastSent = {};
    const sendActivity = (event) => {
      const kind = event?.detail?.kind;
      if (!minGapMs[kind]) return;
      const now = Date.now();
      if (now - (lastSent[kind] || 0) < minGapMs[kind]) return;
      lastSent[kind] = now;
      fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/activity`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ kind }),
      }).catch(() => {});
    };
    window.addEventListener('colearn:activity', sendActivity);

    return () => {
      clearInterval(interval);
      window.removeEventListener('pagehide', sendLeave);
      window.removeEventListener('colearn:activity', sendActivity);
    };
  }, [
    canSendHeartbeat,
    user?.id,
    instanceId,
    groups,
    waitingForQuestions,
    progressStatus,
    currentTimedSection?.key,
    currentTimedSection?.minutes,
  ]);

  useEffect(() => {
    if (!socket) return;

    const handleUpdate = ({ responseKey, value, answeredBy }) => {
      if (answeredBy && String(answeredBy) === String(user?.id)) return;

      // Temporarily mark this key dirty so a concurrent loadActivity() call
      // does not overwrite the fresh socket value with an older DB snapshot
      // (Race B/D fix). The key auto-clears after 3 s.
      dirtyKeysRef?.current?.addTemp?.(responseKey, 3000);

      setExistingAnswers((prev) => ({
        ...prev,
        [responseKey]: {
          ...(prev[responseKey] || {}),
          response: value,
          type: 'text',
        },
      }));

      const mF1 = String(responseKey || '').match(/^(.*)F1$/);
      if (mF1) {
        const qid = mF1[1];
        const txt = String(value ?? '').trim();

        setTextFeedbackShown((prev) => {
          const next = { ...prev };
          if (txt) {
            // Preserve the 'positive' flag that handleSubmit set; socket echoes
            // arrive after the { text, positive } object is already stored, so
            // read it from prev rather than overwriting with a bare string.
            const existingPositive = (typeof prev[qid] === 'object') ? prev[qid].positive : false;
            next[qid] = { text: txt, positive: existingPositive };
          } else {
            delete next[qid];
          }
          return next;
        });
        return;
      }

      const mAF = String(responseKey || '').match(/^(.*)AF$/);
      if (mAF) {
        return;
      }

      const mFM = String(responseKey || '').match(/^(.*)FM$/);
      if (mFM) {
        const qid = mFM[1];
        const positive = String(value ?? '').trim().toLowerCase() === 'accepted';

        setTextFeedbackShown((prev) => {
          const current = prev[qid];
          if (!current) return prev;

          return {
            ...prev,
            [qid]: {
              text: typeof current === 'object' ? current.text : current,
              positive,
            },
          };
        });
        return;
      }
    };

    const handleFeedbackUpdate = ({ responseKey, feedback, followup }) => {
      setCodeFeedbackShown((prev) => ({
        ...prev,
        [responseKey]: feedback ?? null,
      }));

      const m = responseKey.match(/^(.*?)(?:code\d+)$/);
      if (!m) return;
      const qid = m[1];
      const block = findQuestionBlockByQid(qid);
      if (!block) return;

      setFollowupsShown((prev) => {
        const next = { ...prev };
        if (typeof followup === 'string' && followup.trim()) next[qid] = followup;
        else delete next[qid];
        return next;
      });
    };

    // A completed AI exchange on this instance. Turn rows are append-only and
    // keyed by qid, so applying one is idempotent: the student who asked and
    // every observer converge on the same transcript, and a re-delivered event
    // simply rewrites the row it already has.
    const handleAiTurn = ({ qid, turn }) => {
      if (!qid || !turn) return;
      dirtyKeysRef?.current?.addTemp?.(qid, 3000);
      setExistingAnswers((prev) => ({
        ...prev,
        [qid]: { response: JSON.stringify(turn), type: 'text' },
      }));
    };

    socket.on('response:update', handleUpdate);
    socket.on('feedback:update', handleFeedbackUpdate);
    socket.on('ai:turn', handleAiTurn);

    return () => {
      socket.off('response:update', handleUpdate);
      socket.off('feedback:update', handleFeedbackUpdate);
      socket.off('ai:turn', handleAiTurn);
    };
  }, [
    socket,
    user?.id,
    findQuestionBlockByQid,
    setExistingAnswers,
    setTextFeedbackShown,
    setCodeFeedbackShown,
    setFollowupsShown,
  ]);

  return { socket, signedOut, isDemoGuest };
}
