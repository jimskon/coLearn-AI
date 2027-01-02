# Database backups

Every coLearn-AI server should back up its database nightly. Deleting an
activity deletes all student work on it, and before these scripts there was no
way to get that back.

## Check or set up a server

From the app's install folder, as the user that owns the app (no sudo):

```bash
cd /opt/coLearn-AI
./setup-backups.sh
```

If backups are already set up, it shows their status: the nightly time, the
last good backup and how long ago it was, whether the newest backup passes its
check, how many copies are kept, disk space, and any failed run. It also offers
to update the installed scripts when they are older than the checkout.

If backups are not set up, it explains what setting up would do and asks
whether to start them, then asks what time to run each night (default 02:30,
server clock). Setting up adds one crontab line and takes a first backup
straight away.

`./setup-backups.sh --yes` sets up or updates without asking, and
`--at HH:MM` picks the time. The exit status is 0 only when backups are set up
and healthy, so it can be used in other scripts or monitoring.

Pulling a new version does not set up backups by itself: run
`./setup-backups.sh` once on every new server, and again after an update to
refresh the installed scripts.

## What you get

`~/colearn-backups/` (mode 700):

| Folder | Kept | What |
|---|---|---|
| `daily/` | newest 14 | one compressed dump per night |
| `weekly/` | newest 8 | first dump of each ISO week (hard link, no extra space) |
| `monthly/` | newest 12 | first dump of each month (hard link) |
| `pre-deploy/` | newest 10 | taken by `deploy-production.sh` before it changes anything |
| `pre-upgrade/` | newest 10 | taken by `upgrade.sh` once the app has stopped, before it migrates |
| `pre-restore/` | newest 10 | taken by `restore-db.sh` before it replaces the database |

Each dump is checked before it is kept: gzip integrity, the dump's completion
trailer, and one `CREATE TABLE` for every table in the live database. A
`.sha256` file sits beside each dump. `last-success` holds the time of the last
good nightly run and `backup.log` the history. Change retention with
`KEEP_DAILY`, `KEEP_WEEKLY`, `KEEP_MONTHLY`, `KEEP_TAGGED`, and the location
with `BACKUP_DIR`.

The backup stops, without writing, if the disk has less than 200 MB free or
less than three times the last dump's size.

## Check a single backup

```bash
~/colearn-backups/bin/restore-db.sh --check ~/colearn-backups/daily/<file>.sql.gz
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
