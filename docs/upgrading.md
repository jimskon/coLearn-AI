# Upgrading a server

`scripts/upgrade.sh` moves a server to a new version, checks that no past work changed, and puts everything back if anything goes wrong. `scripts/rollback.sh` undoes a finished upgrade later.

Run both as the user that owns the app. Neither uses `sudo`.

## The first time

A server older than 2.4 does not have the script yet. Take it from the new version:

```bash
cd /opt/coLearn-AI
git fetch origin
git show origin/main:scripts/upgrade.sh > ~/upgrade.sh
bash ~/upgrade.sh --check
bash ~/upgrade.sh
```

After that, use the installed one:

```bash
cd /opt/coLearn-AI
scripts/upgrade.sh --check   # build and test the new version; change nothing
scripts/upgrade.sh           # upgrade
```

`--check` can be run at any time, even during a class. It makes the server work harder for a minute or two, but the site keeps running. The upgrade itself takes the site down, usually for under a minute, so pick a quiet time; it shows how many students are connected before it asks you to confirm.

Once you have confirmed, the upgrade runs to the end even if your SSH connection drops. Look in its log for the result. Pressing Ctrl-C stops the upgrade and puts the old version back.

## What it does

While the site keeps running, in a new folder under `~/colearn-upgrades/`:

1. Fetches the new version, and stops if the server has local edits, commits the new version lacks, or untracked files it would overwrite.
2. Copies in what is particular to this server: `client/.env`, the exact server package versions it runs, and any pictures added by hand under `client/public`.
3. Installs packages, runs the server tests and builds the client.

Then, with the app stopped:

4. Backs up the database to `~/colearn-backups/pre-upgrade/`.
5. Takes a [fingerprint](../migrations/README.md#checking-that-past-work-is-unchanged) of all past work, applies the pending migrations, takes another, and compares them.
6. Starts the new version on a private port, to see that it serves the site and reads the database.
7. Switches the code, server packages and built client, and restarts the app.

If a step before the app stops fails, nothing has changed. If a later one fails, the old code and the database from step 4 are put back and checked against the first fingerprint. Anything written in between is in a second backup, `~/colearn-backups/pre-restore/`.

Exit status: 0 done; 1 failed, with the old version running; 2 failed and needs attention; 3 cancelled.

| Option | |
|---|---|
| `--check` | Do steps 1–3 only |
| `--ref REF` | Upgrade to another branch, tag or commit instead of `origin/main` |
| `--skip-tests` | Skip the server tests |
| `--yes` | Do not ask |
| `--force` | Allow a target that lacks commits this server has, or that is already checked out |

`APP_DIR`, `PM2_APP`, `UPGRADE_DIR` and `BACKUP_DIR` can be set in the environment for a server that is not laid out in the usual way.

## Undoing an upgrade

```bash
scripts/rollback.sh
```

This puts back the previous code, packages and built client, and leaves the database alone, so work done since the upgrade is kept. Migrations add to the database without removing anything, so the older version can still use it, unless a release's notes say otherwise.

```bash
scripts/rollback.sh --restore-db
```

This also puts the database back as it was before the upgrade. **All work since the upgrade is removed.** It is saved in `~/colearn-backups/pre-restore/` first.

If the installed script is missing or broken, each upgrade keeps its own copy: `bash ~/colearn-upgrades/<time>/upgrade.sh rollback`.

## What is kept

Each run has a folder in `~/colearn-upgrades/` with its log, both fingerprints and the output of the tests, build and migrations. The two newest also keep the files needed to roll back, about 200 MB each. The last 10 `pre-upgrade` backups are kept.

## Smaller updates

`scripts/deploy-production.sh` still works for an update with no database migrations. If the update has any, it stops before changing anything and points here.

## Pages that are open during an upgrade

A page compares its version with the server's when it is opened, when the browser tab comes back into view, and every five minutes. An old page reloads by itself when it is opened; one that is in use shows a **Reload** button. A page from before version 2.7.3 has no such check: when a group submits an answer there, it is asked to reload the page.
