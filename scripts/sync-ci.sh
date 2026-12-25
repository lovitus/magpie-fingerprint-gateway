#!/usr/bin/env bash
# Prepare exactly the same tree in the read-only and publishing jobs.
# Never invoke the candidate's scripts from a job with write permissions.
set -euo pipefail
base=$(cat upstream.lock)
next=${1:?expected upstream commit}
[[ $base =~ ^[0-9a-f]{40}$ && $next =~ ^[0-9a-f]{40}$ ]]
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git merge-base --is-ancestor "$base" HEAD
if [[ $base != "$next" ]]; then
  git fetch --no-tags https://github.com/2010384626/Magpie-Fingerprint-Lab.git "$next"
  git merge-base --is-ancestor "$base" "$next"
  # Fail closed for privileged paths, new executable entry points and symlinks.
  python3 - "$base" "$next" <<'PY'
import json, subprocess, sys
base, tip = sys.argv[1:]
def git(*args): return subprocess.check_output(['git', *args])
def manifest(ref):
    data = json.loads(git('show', ref+':package.json'))
    data.pop('version', None)
    return data
changed = git('diff', '--no-renames', '--name-only', '-z', base, tip).split(b'\0')
for raw in filter(None, changed):
    p = raw.decode()
    if p == 'package.json' and manifest(base) == manifest(tip): continue
    safe = (p.startswith('docs/') or p in {'README.md', 'README_zh.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'ui/style.css', 'ui/i18n.js', 'lib/stats.mjs', 'lib/presets.mjs', 'lib/engine/verdict.mjs', 'lib/engine/meter.mjs', 'lib/engine/challenges.mjs'} or p.startswith(('ui/components/', 'ui/views/')) and p.endswith('.js') and p not in {'ui/views/settings.js','ui/views/gateway.js','ui/views/notify.js'})
    if not safe: sys.exit('Protected upstream change requires review: '+repr(p))
    entry = git('ls-tree', tip, '--', p)
    if entry and not entry.startswith(b'100644 blob '): sys.exit('Unexpected file mode: '+repr(p))
PY
  git merge --no-ff --no-commit "$next"
  printf '%s\n' "$next" > upstream.lock
  git add upstream.lock
  git diff --cached --check
fi
printf 'tree=%s\n' "$(git write-tree)" >> "$GITHUB_OUTPUT"
