#!/usr/bin/env bash
# Bump the release version, commit the bump, and push the current branch.
#
#   npm run pushpatch    1.23.0 -> 1.23.1
#   npm run pushminor    1.23.0 -> 1.24.0
#
# Commit your own work first: this refuses to run with uncommitted changes to
# tracked files, so the version commit contains only the version bump.
set -euo pipefail

kind="${1:-patch}"
case "$kind" in
  patch|minor|major) ;;
  *) echo "Usage: $0 patch|minor|major" >&2; exit 1 ;;
esac

cd "$(git rev-parse --show-toplevel)"

branch="$(git branch --show-current)"
if [[ -z "$branch" ]]; then
  echo "Not on a branch (detached HEAD). Check out a branch first." >&2
  exit 1
fi
if [[ "$branch" == "main" ]]; then
  echo "You are on main. Switch to your feature branch; main changes go through a PR." >&2
  exit 1
fi
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "You have uncommitted changes. Commit or stash them first:" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi

node scripts/bump-version.mjs "$kind"
version="$(tr -d '[:space:]' < VERSION)"

git add VERSION package.json client/package.json server/package.json
git commit -q -m "Bump version to $version"
git push -u origin "$branch"
echo "Pushed $branch at version $version"
