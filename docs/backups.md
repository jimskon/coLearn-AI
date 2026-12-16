# Database backups

Every coLearn-AI server should back up its database nightly. Deleting an
activity deletes all student work on it, and before these scripts there was no
way to get that back.

## Install on a server

As the user that owns the app (no sudo needed), from the app checkout:

```bash
scripts/install-backup-cron.sh --app-dir /opt/coLearn-AI
```

This copies the scripts to `~/colearn-backups/bin`, adds a crontab line that
runs at 2:30 AM (`--at "MINUTE HOUR"` to change it), and runs a first backup.
Run it again after pulling a new version to update the installed copy.

## What you get

`~/colearn-backups/` (mode 700):

| Folder | Kept | What |
|---|---|---|
| `daily/` | newest 14 | one compressed dump per night |
| `weekly/` | newest 8 | first dump of each ISO week (hard link, no extra space) |
| `monthly/` | newest 12 | first dump of each month (hard link) |
| `pre-deploy/` | newest 10 | taken by `deploy-production.sh` before it changes anything |
| `pre-restore/` | newest 10 | taken by `restore-db.sh` before it replaces the database |

Each dump is checked before it is kept: gzip integrity, the dump's completion
trailer, and one `CREATE TABLE` for every table in the live database. A
`.sha256` file sits beside each dump. `last-success` holds the time of the last
good nightly run and `backup.log` the history. Change retention with
`KEEP_DAILY`, `KEEP_WEEKLY`, `KEEP_MONTHLY`, `KEEP_TAGGED`, and the location
with `BACKUP_DIR`.

The backup stops, without writing, if the disk has less than 200 MB free or
less than three times the last dump's size.

## Check that it is working

```bash
cat ~/colearn-backups/last-success
tail ~/colearn-backups/backup.log
~/colearn-backups/bin/restore-db.sh --check "$(ls -1t ~/colearn-backups/daily/*.sql.gz | head -1)"
```

## Restore

Whole database (asks you to type the database name, and backs up the current
state first):

```bash
pm2 stop colearn-ai
~/colearn-backups/bin/restore-db.sh ~/colearn-backups/daily/<file>.sql.gz
pm2 start colearn-ai
```

Only some rows, for example one deleted activity and its students' work: create
a spare database as a MariaDB admin, grant the app's user access to it, load
the dump there with `--into`, and copy the rows you need across:

```bash
~/colearn-backups/bin/restore-db.sh ~/colearn-backups/daily/<file>.sql.gz --into colearn_recover
```

The rows for one activity are in `pogil_activities`, then `activity_instances`
for it, then `group_members`, `responses` and `response_drafts` for those instances,
then `followups` and `feedback` for those responses. Insert them in that order.

## Limits

Backups live on the same server as the database. They protect against
mistakes (a deleted activity, a bad migration) but not against losing the
server. Copy `~/colearn-backups` to another machine, or use the hosting
provider's snapshots, for that.
