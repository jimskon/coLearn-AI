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
  'GET /api/runtime/version',
]);
const OPEN_ROUTERS = new Set(['/api/auth']);

const indexSource = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');

function mountedRouters() {
  const mounts = [...indexSource.matchAll(/app\.use\('(\/api\/[\w-]+)', require\('(\.\/[\w/-]+)'\)\)/g)]
    .map(([, prefix, file]) => ({ prefix, file, router: require(path.join('..', file)) }));
  mounts.push({ prefix: '/api/ai', file: './ai/routes', router: require('../ai/routes') });
  return mounts;
}

// Handlers index.js attaches directly, such as the Trial Run routes.
function directRoutes() {
  return [...indexSource.matchAll(/app\.(get|post|put|patch|delete)\('(\/api\/[^']+)', require\('(\.\/[\w/-]+)'\)\.(\w+)\)/g)]
    .map(([, method, routePath, file, name]) => ({ method, path: routePath, handler: require(path.join('..', file))[name] }));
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

// The two functions above read index.js as text, so a mount written another way
// would go unchecked. This fails instead.
test('every router and direct route in index.js is checked', () => {
  const serverDir = path.join(__dirname, '..');
  const onDisk = fs.readdirSync(serverDir)
    .filter((dir) => fs.existsSync(path.join(serverDir, dir, 'routes.js')))
    .map((dir) => `./${dir}/routes`);
  assert.deepEqual(mountedRouters().map((m) => m.file).sort(), onDisk.sort());

  const prefixes = [...indexSource.matchAll(/app\.use\(\s*['"`](\/api\/[^'"`]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(prefixes)].sort(), mountedRouters().map((m) => m.prefix).sort());

  const direct = [...indexSource.matchAll(/app\.(?:get|post|put|patch|delete|all)\(\s*['"`]\/api\//g)];
  assert.equal(directRoutes().length, direct.length);
});

test('routes refuse callers who are not signed in', async () => {
  const mounts = mountedRouters();
  assert.ok(mounts.length >= 14, 'found the routers mounted in index.js');

  const app = express();
  app.use(express.json());
  for (const { prefix, router } of mounts) {
    if (typeof router === 'function') app.use(prefix, router);
  }
  // Not behind the /api/ai router here, so each handler's own check is tested.
  const direct = directRoutes().map((route) => ({ ...route, url: `/direct${route.path}` }));
  for (const { method, url, handler } of direct) app[method](url, handler);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const originalQuery = db.query;
  let queries = 0;
  db.query = async () => { queries += 1; throw new Error('no query expected'); };

  try {
    const routes = mounts.filter((m) => !OPEN_ROUTERS.has(m.prefix)).flatMap(routesOf)
      .concat(direct.map(({ method, url }) => ({ method: method.toUpperCase(), path: url })));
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
