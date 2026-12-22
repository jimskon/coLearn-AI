#!/usr/bin/env bash
# Go back to the version before the last upgrade.sh, keeping all work stored
# since. With --restore-db, also put the database back as it was then.
# Details: docs/upgrading.md
exec bash "$(dirname "${BASH_SOURCE[0]}")/upgrade.sh" rollback "$@"
