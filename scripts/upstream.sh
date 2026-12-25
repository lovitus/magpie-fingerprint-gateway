#!/bin/sh
# Keep the installed checkout unchanged. Never execute code from an unseen revision.
set -eu
cd "$(git rev-parse --show-toplevel)"
read -r base < upstream.lock
git merge-base --is-ancestor "$base" HEAD || { echo 'Invalid upstream.lock' >&2; exit 1; }
case "${1-check}" in
  patch) git diff --binary "$base" HEAD -- . ':!upstream.lock'; exit ;;
  check|stage) ;;
  *) echo 'Usage: sh scripts/upstream.sh [check|stage|patch]' >&2; exit 2 ;;
esac
git fetch --no-tags https://github.com/2010384626/Magpie-Fingerprint-Lab.git refs/heads/main
next=$(git rev-parse FETCH_HEAD)
printf 'Pinned %s\nUpstream %s\n' "$base" "$next"
if [ "$next" = "$base" ]; then exit 0; fi
git diff --stat "$base" "$next"
if [ "${1-check}" = check ]; then exit 0; fi
test -z "$(git status --porcelain)" || { echo 'Commit or stash local work first.' >&2; exit 1; }
git merge-base --is-ancestor "$base" "$next" || { echo 'Upstream history diverged. Review manually.' >&2; exit 1; }
work=$(mktemp -d "${TMPDIR:-/tmp}/fingerprint-review.XXXXXXXX")
printf 'Review checkout: %s\n' "$work"
git worktree add --detach "$work" HEAD
git -C "$work" merge --no-ff --no-commit "$next" || { echo 'Resolve conflicts in the review checkout. Installed files are unchanged.' >&2; exit 1; }
printf '%s\n' "$next" > "$work/upstream.lock"
git -C "$work" add upstream.lock
git -C "$work" diff --cached --stat
echo 'Review the staged changes before testing. No code was installed or executed.'
