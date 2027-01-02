# Database migrations

Each file here named `NNN_description.ext` is one migration. `server/scripts/migrate.js` applies them in number order, once each, and records every one it applies in the `schema_migrations` table, so running it again applies only what is new.

```bash
cd server
node scripts/migrate.js status        # applied, pending, and any that changed since applied
node scripts/migrate.js up            # apply every pending migration
node scripts/migrate.js up --dry-run  # list what would be applied
```

`migrations/run-all.sh` runs `migrate.js up`, so the installers and older notes that call it keep working. Without Node or `server/node_modules`, it falls back to running every `.sh` migration directly, as it did before the runner existed.

The database is the one in `server/.env`. `DB_*` variables set in the environment win, so a copy can be migrated without editing `.env`:

```bash
DB_NAME=csits_copy node scripts/migrate.js up
```

## Writing a migration

Take the next unused number. Two files with the same number stop the runner.

| Kind | Form | Notes |
|---|---|---|
| `.sql` | SQL statements separated by `;` | Run on one connection inside a transaction. MariaDB commits `CREATE` and `ALTER` at once, so only data changes are rolled back on failure. `DELIMITER` is not supported. |
| `.js` | `module.exports = { up: async (conn) => { ... } }` | `conn` is a mysql2 promise connection. Use this for data migrations that need code. |
| `.sh` | A bash script that sources `db.sh` and uses `db_exec` | The original kind, used by 001–027. Never read `server/.env` directly: the runner passes the database in `DB_*` with `COLEARN_MIGRATE_ENV=1`, and `db.sh` honours it. |

Once a migration has run on a production server, do not change what it does. The runner never runs an applied migration again; if its file changes, `status` lists it as changed. Write a new migration instead.

Migrations add; they do not delete. A migration that removes or rewrites past answers, runs or activity text fails the fingerprint check below.

### The first run on an existing database

Before 2.3.0, `run-all.sh` ran all 001–027 on every call; they are written to be safe to repeat. A database with no `schema_migrations` table therefore gets all 27 once more on its first `up`, and from then on each is recorded. `002` is skipped under the runner: it regenerates `schema.sql` in the checkout rather than changing the database (use `scripts/export_schema.sh` for that).

## Checking that past work is unchanged

`server/scripts/fingerprint.js` records counts and hashes (never answers) of everything that describes past work:

- each run's row: course, activity, group, status, score, submission and review times;
- each run's stored answers, unsaved answers and group members;
- each activity's text and source;
- each run's research reconstruction, as the research pages compute it;
- the row count of every table.

`scripts/upgrade.sh` does all of this for you, and undoes the upgrade if past work changed; see [docs/upgrading.md](../docs/upgrading.md). By hand, take one before and one after, then compare:

```bash
cd server
node scripts/fingerprint.js snapshot --out ~/colearn-fingerprints/before.json
node scripts/migrate.js up
node scripts/fingerprint.js snapshot --out ~/colearn-fingerprints/after.json
node scripts/fingerprint.js compare ~/colearn-fingerprints/before.json ~/colearn-fingerprints/after.json
```

`compare` exits 1 if any run, answer, activity text or research reconstruction changed or disappeared, or a table lost rows. New tables, new rows and new runs are listed as notes and do not fail it. Research runs of an activity whose text could not be read (an unreachable Google Doc) are noted, not failed. `--no-research` skips research reconstructions, which take most of the time.

Snapshots go to `~/colearn-fingerprints/` by default, outside the app checkout.
