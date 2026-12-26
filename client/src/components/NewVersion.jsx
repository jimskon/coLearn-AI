import React, { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import { API_BASE_URL } from '../config';
import { APP_VERSION } from '../version';
import { versionStep } from '../utils/newVersion';

const CHECK_MS = 5 * 60 * 1000;

async function reload(server) {
  try {
    sessionStorage.setItem('reloadedFor', `${APP_VERSION}>${server}`);
  } catch {
    return; // Without a note that it was tried, it could reload for ever.
  }
  // Replace the browser's stored copy of the page first.
  await fetch(window.location.href, { cache: 'reload' }).catch(() => {});
  window.location.reload();
}

function wasTried(server) {
  try {
    return sessionStorage.getItem('reloadedFor') === `${APP_VERSION}>${server}`;
  } catch {
    return true;
  }
}

/** Keeps open pages from running an old version after the server was upgraded. */
export default function NewVersion() {
  const { pathname } = useLocation();
  const [offered, setOffered] = useState(null);

  const look = useCallback(async (opened) => {
    if (import.meta.env.DEV) return;
    try {
      const res = await fetch(`${API_BASE_URL}/api/runtime/version`, { cache: 'no-store' });
      if (!res.ok) return;
      const { version: server } = await res.json();
      const step = versionStep({ page: APP_VERSION, server, opened, tried: wasTried(server) });
      if (step === 'reload') await reload(server);
      else setOffered(step === 'offer' ? server : null);
    } catch {
      // The server may be restarting; the next look will tell.
    }
  }, []);

  useEffect(() => { look(true); }, [look, pathname]);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') look(false); };
    const timer = setInterval(() => look(false), CHECK_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [look]);

  if (!offered) return null;
  return (
    <div
      role="status"
      className="position-fixed bottom-0 start-50 translate-middle-x mb-3 px-3 py-2 bg-white border rounded shadow d-flex align-items-center gap-3"
      style={{ zIndex: 2000 }}
    >
      <span>coLearn-AI has been updated. Reload the page to use the new version.</span>
      <Button size="sm" onClick={() => reload(offered)}>Reload</Button>
    </div>
  );
}
