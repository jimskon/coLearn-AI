'use strict';

// Every API route must refuse a caller who is not signed in, unless it is
// listed in OPEN_ROUTES. New routers mounted in index.js are covered too.

process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-key';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const db = require('../db');

const OPEN_ROUTES = new Set([
  'GET /api/classes/', // sign-up and demo pages; also a deployment health check
  'POST /api/demo/:demoCode/info-request',
  'GET /api/runtime/config',
]);
const OPEN_ROUTERS = new Set(['/api/auth']);

const indexSource = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');

function mountedRouters() {
  const mounts = [...indexSource.matchAll(/app\.use\('(\/api\/[\w-]+)', require\('(\.\/[\w/]+)'\)\)/g)]
    .map(([, prefix, file]) => ({ prefix, router: require(path.join('..', file)) }));
  mounts.push({ prefix: '/api/ai', router: require('../ai/routes') });
  return mounts;
}

function routesOf({ prefix, router }) {
  return (router.stack || [])
    .filter((layer) => layer.route)
    .flatMap(({ route }) => [route.path].flat().flatMap((routePath) =>
      Object.keys(route.methods)
        .filter((method) => method !== '_all')
        .map((method) => ({ method: method.toUpperCase(), path: `${prefix}${routePath}` }))))
    .filter((route) => !route.path.includes('*'));
}

test('routes refuse callers who are not signed in', async () => {
  const mounts = mountedRouters();
  assert.ok(mounts.length >= 14, 'found the routers mounted in index.js');

  const app = express();
  app.use(express.json());
  for (const { prefix, router } of mounts) {
    if (typeof router === 'function') app.use(prefix, router);
  }
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const originalQuery = db.query;
  let queries = 0;
  db.query = async () => { queries += 1; throw new Error('no query expected'); };

  try {
    const routes = mounts.filter((m) => !OPEN_ROUTERS.has(m.prefix)).flatMap(routesOf);
    assert.ok(routes.length > 90, `found ${routes.length} routes`);
    for (const open of OPEN_ROUTES) {
      assert.ok(routes.some((r) => `${r.method} ${r.path}` === open), `${open} exists`);
    }

    const leaks = [];
    for (const { method, path: routePath } of routes) {
      if (OPEN_ROUTES.has(`${method} ${routePath}`)) continue;
      queries = 0;
      const url = routePath.replace(/:\w+/g, '1');
      const status = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: method === 'GET' ? undefined : JSON.stringify({ instanceId: 1, userId: 1, courseId: 1 }),
        signal: AbortSignal.timeout(2000),
      }).then((res) => res.status, () => 'no reply');
      if (![401, 403].includes(status) || queries) {
        leaks.push(`${method} ${routePath} -> ${status}, ${queries} queries`);
      }
    }
    assert.deepEqual(leaks, []);
  } finally {
    db.query = originalQuery;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the AI routes are mounted after the session, which supplies the signed-in user', () => {
  assert.ok(indexSource.indexOf('app.use(sessionMiddleware)') < indexSource.indexOf("app.use('/api/ai'"));
});
