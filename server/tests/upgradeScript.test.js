// Runs scripts/upgrade.sh against a small made-up app: a real git repository,
// a real HTTP server and stand-ins for pm2, npm and the database tools. The
// "database" is one text file, so a test can see whether it was put back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SCRIPTS = path.join(__dirname, '..', '..', 'scripts');
const has = (tool) => spawnSync('bash', ['-c', `command -v ${tool}`]).status === 0;
const skip = ['git', 'curl', 'flock', 'sha256sum'].every(has) && process.platform === 'linux'
  ? false
  : 'needs Linux with git, curl, flock and sha256sum';

const SERVER = `
if (process.env.APP_BREAKS || require('fs').existsSync(__dirname + '/BROKEN')) { console.error('cannot start'); process.exit(1); }
require('http').createServer((req, res) => {
  res.setHeader('X-POGIL-PID', String(process.pid));
  res.end(require('fs').readFileSync(__dirname + '/../VERSION', 'utf8'));
}).listen(process.env.PORT || Number(require('fs').readFileSync(__dirname + '/.env', 'utf8').match(/PORT=(\\d+)/)[1]), '127.0.0.1');
`;
// The database is $BACKUP_DIR/../db.txt. Past work is its first line.
const FINGERPRINT = `
const fs = require('fs'); const [cmd, ...a] = process.argv.slice(2); const db = process.env.BACKUP_DIR + '/../db.txt';
if (cmd === 'snapshot') fs.writeFileSync(a[a.indexOf('--out') + 1], fs.readFileSync(db, 'utf8').split('\\n')[0]);
else if (fs.readFileSync(a[0], 'utf8') !== fs.readFileSync(a[1], 'utf8')) { console.log('1 difference(s) in past work'); process.exit(1); }
else console.log('Past work is unchanged.');
`;
const MIGRATE = `
const fs = require('fs'); const db = process.env.BACKUP_DIR + '/../db.txt'; const mode = fs.readFileSync(__dirname + '/mode', 'utf8').trim();
if (process.argv[2] === 'status') { console.log('Database: 1 pending.'); process.exit(0); }
if (mode === 'fails') { fs.appendFileSync(db, 'half a migration\\n'); console.error('Migration failed'); process.exit(1); }
if (mode === 'slow') { fs.appendFileSync(db, 'half a migration\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000); }
if (mode === 'damages') fs.writeFileSync(db, 'changed answers\\n');
fs.appendFileSync(db, 'migrated\\n'); console.log('Applied 1 migration(s).');
`;
const BACKUP = `#!/usr/bin/env bash
set -e; mkdir -p "$BACKUP_DIR/$BACKUP_TAG"; gzip -c "$BACKUP_DIR/../db.txt" > "$BACKUP_DIR/$BACKUP_TAG/$(date +%s%N).sql.gz"
`;
const RESTORE = `#!/usr/bin/env bash
set -e; BACKUP_TAG=pre-restore bash "$(dirname "$0")/backup-db.sh"; gzip -dc "\${@: -1}" > "$BACKUP_DIR/../db.txt"
`;
const NPM = `#!/usr/bin/env bash
case "$*" in
  install*) mkdir -p node_modules; cp ../VERSION node_modules/marker ;;
  ci*) mkdir -p node_modules ;;
  *build*) mkdir -p dist; cp ../VERSION dist/index.html; [ ! -d public ] || cp -r public/. dist/ ;;
  *test:unit*) [ ! -f tests-fail ] ;;
esac
`;
const PM2 = `#!/usr/bin/env bash
pidfile="$PM2_STATE/pid"
stop() {
  pid="$(cat "$pidfile" 2>/dev/null)"; echo 0 > "$pidfile"
  [ "\${pid:-0}" -gt 1 ] || return 0 # kill 0 would end the whole test run
  kill "$pid" 2>/dev/null; while kill -0 "$pid" 2>/dev/null; do sleep 0.05; done
}
case "$1" in
  pid) cat "$pidfile" ;;
  stop) stop ;;
  restart) stop; env -u PORT setsid node "$APP_DIR/server/index.js" >/dev/null 2>&1 & echo $! > "$pidfile"; echo restart >> "$PM2_STATE/log" ;;
esac
`;

let nextPort = 20000 + (process.pid % 20000);

function world(t, change = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'colearn-upgrade-'));
  const p = (...parts) => path.join(root, ...parts);
  const write = (file, text, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  };
  const env = {
    ...process.env,
    PATH: `${p('bin')}:${process.env.PATH}`,
    HOME: root,
    APP_DIR: p('app'),
    UPGRADE_DIR: p('upgrades'),
    BACKUP_DIR: p('backups'),
    PM2_STATE: root,
    HEALTH_SECONDS: '4',
    MIN_FREE_MB: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    DB_NAME: 'the_wrong_database',
  };
  const sh = (cmd, cwd = root) => {
    const r = spawnSync('bash', ['-c', cmd], { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, `${cmd}\n${r.stdout}${r.stderr}`);
    return r.stdout.trim();
  };
  t.after(() => {
    spawnSync('pm2', ['stop'], { env });
    fs.rmSync(root, { recursive: true, force: true });
  });

  write(p('bin/npm'), NPM, 0o755);
  write(p('bin/pm2'), PM2, 0o755);
  write(p('db.txt'), 'answers\n');
  sh('git config --global user.email t@example.com; git config --global user.name T; git config --global init.defaultBranch main; git init -q origin');
  const repo = (file) => p('origin', file);
  write(repo('.gitignore'), 'node_modules\ndist\nserver/.env\nserver/package-lock.json\n');
  write(repo('VERSION'), '1.0.0\n');
  write(repo('server/index.js'), SERVER);
  write(repo('client/public/logo.txt'), 'logo');
  sh('git add -A && git commit -qm one', p('origin'));
  sh('git clone -q origin app');

  nextPort += 1;
  write(p('app/server/.env'), `PORT=${nextPort}\nDB_NAME="live"\nDB_USER=u\n`);
  write(p('app/server/node_modules/marker'), '1.0.0\n');
  write(p('app/client/dist/index.html'), '1.0.0\n');
  write(p('app/client/dist/logo.txt'), 'logo');
  write(p('app/client/public/local.txt'), 'put here by hand');
  sh('pm2 restart app && rm -f log');

  write(repo('VERSION'), '2.0.0\n');
  write(repo('server/scripts/fingerprint.js'), FINGERPRINT);
  write(repo('server/scripts/migrate.js'), MIGRATE);
  write(repo('server/scripts/mode'), change.migration || 'ok');
  write(repo('scripts/backup-db.sh'), BACKUP);
  write(repo('scripts/restore-db.sh'), RESTORE);
  fs.copyFileSync(path.join(SCRIPTS, 'upgrade.sh'), repo('scripts/upgrade.sh'));
  for (const file of change.files || []) write(repo(file), 'x');
  sh('git add -A && git commit -qm two', p('origin'));

  return {
    p,
    env,
    sh,
    write,
    run: (args = ['--yes'], extra = {}) => {
      const { input, ...more } = extra;
      const r = spawnSync('bash', [path.join(SCRIPTS, 'upgrade.sh'), ...args], { env: { ...env, ...more }, encoding: 'utf8', cwd: root, input: input ?? '' });
      return { code: r.status, out: r.stdout + r.stderr };
    },
    served: () => sh(`curl -s http://127.0.0.1:${nextPort}/`),
    code: () => sh('git describe --always --all HEAD >/dev/null; cat VERSION server/node_modules/marker client/dist/index.html | tr "\\n" " "', p('app')),
    db: () => fs.readFileSync(p('db.txt'), 'utf8'),
    restarted: () => fs.existsSync(p('log')),
  };
}

const allAt = (v) => `${v} ${v} ${v}`;

test('upgrades, keeps hand-added pictures, and rolls back with later work kept', { skip }, (t) => {
  const w = world(t);
  const up = w.run();
  assert.equal(up.code, 0, up.out);
  assert.equal(w.code(), allAt('2.0.0'));
  assert.equal(w.served(), '2.0.0');
  assert.equal(w.db(), 'answers\nmigrated\n');
  assert.ok(fs.existsSync(w.p('app/client/dist/local.txt')));
  assert.equal(w.sh('git branch --show-current; git status --porcelain --untracked-files=no', w.p('app')), 'main');

  fs.appendFileSync(w.p('db.txt'), 'new work\n');
  const back = w.run(['rollback', '--yes']);
  assert.equal(back.code, 0, back.out);
  assert.equal(w.code(), allAt('1.0.0'));
  assert.equal(w.served(), '1.0.0');
  assert.equal(w.db(), 'answers\nmigrated\nnew work\n');

  // Nothing is left to roll back, and the upgrade can be done again.
  assert.equal(w.run(['rollback', '--yes']).code, 1);
  const again = w.run();
  assert.equal(again.code, 0, again.out);
  assert.equal(w.served(), '2.0.0');
});

test('rollback --restore-db puts the database back and backs up what it replaces', { skip }, (t) => {
  const w = world(t);
  assert.equal(w.run().code, 0);
  const back = w.run(['rollback', '--restore-db', '--yes']);
  assert.equal(back.code, 0, back.out);
  assert.equal(w.db(), 'answers\n');
  assert.equal(w.served(), '1.0.0');
  assert.equal(fs.readdirSync(w.p('backups/pre-restore')).length, 1);
});

for (const [name, change] of [
  ['a migration changes past work', { migration: 'damages' }],
  ['a migration fails part way', { migration: 'fails' }],
  ['the new version does not start', { files: ['server/BROKEN'] }],
]) {
  test(`puts everything back when ${name}`, { skip }, (t) => {
    const w = world(t, change);
    const r = w.run();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /failed and was undone\. 1\.0\.0 is running/);
    assert.equal(w.db(), 'answers\n');
    assert.equal(w.code(), allAt('1.0.0'));
    assert.equal(w.served(), '1.0.0');
  });
}

test('puts everything back when the switch itself is interrupted', { skip }, (t) => {
  const w = world(t);
  // The live restart after the switch fails once; the rollback's restart works.
  w.write(w.p('bin/pm2'), PM2.replace('restart) stop;', 'restart) stop; if [ ! -f "$PM2_STATE/failed" ]; then touch "$PM2_STATE/failed"; exit 1; fi;'), 0o755);
  const r = w.run();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Switching to 2\.0\.0/);
  assert.equal(w.db(), 'answers\n');
  assert.equal(w.code(), allAt('1.0.0'));
  assert.equal(w.served(), '1.0.0');
});

test('Ctrl-C during the migration puts everything back', { skip }, async (t) => {
  const w = world(t, { migration: 'slow' });
  // Its own process group, so the signal reaches the script and its children, as Ctrl-C does.
  const child = spawn('bash', [path.join(SCRIPTS, 'upgrade.sh'), '--yes'], { env: w.env, detached: true });
  let out = '';
  let sent = false;
  const watch = (chunk) => {
    out += chunk;
    if (!sent && /Migrating the database/.test(out)) {
      sent = true;
      setTimeout(() => process.kill(-child.pid, 'SIGINT'), 500);
    }
  };
  child.stdout.on('data', watch);
  child.stderr.on('data', watch);
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 1, out);
  assert.match(out, /failed and was undone/);
  assert.equal(w.db(), 'answers\n');
  assert.equal(w.code(), allAt('1.0.0'));
  assert.equal(w.served(), '1.0.0');
});

test('failing tests, --check, and an unconfirmed upgrade never touch the running app', { skip }, (t) => {
  const broken = world(t, { files: ['server/tests-fail'] });
  const failed = broken.run();
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /Stopped before anything changed/);

  const w = world(t);
  assert.equal(w.run(['--check']).code, 0);
  const cancelled = w.run([], { input: 'no\n' });
  assert.equal(cancelled.code, 3, cancelled.out);
  for (const each of [broken, w]) {
    assert.equal(each.restarted(), false);
    assert.equal(each.code(), allAt('1.0.0'));
    assert.equal(each.db(), 'answers\n');
  }
});

test('refuses local edits, files it would overwrite, and a target missing local commits', { skip }, (t) => {
  const w = world(t, { files: ['notes.txt'] });
  w.write(w.p('app/notes.txt'), 'mine');
  assert.match(w.run().out, /would be overwritten[^]*notes\.txt/);
  fs.rmSync(w.p('app/notes.txt'));

  w.write(w.p('app/client/public/logo.txt'), 'edited');
  assert.match(w.run().out, /local edits to tracked files/);
  w.sh('git commit -qam local', w.p('app'));
  assert.match(w.run().out, /does not contain everything this server is running/);
  assert.equal(w.restarted(), false);
});
