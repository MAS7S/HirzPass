#!/usr/bin/env bash
# Says whether main holds a change of the app since a release: "true", or "false" when every file that
# changed is a test or a document. When in doubt it says "true".
#
# It compares with the newest release and not with the commit before this one, so a change whose own run
# failed or left publishing to a newer run is never lost.
#
# Usage: release-needed.sh TAG [COMMIT]
set -uo pipefail

tag="${1:-}"
commit="${2:-HEAD}"
# None of these files is part of the web app, the Android app, the Windows app or the extension.
not_shipped='^(tests/|web/tests/|docs/|(AGENTS|CLAUDE|GEMINI|README)\.md$)'

# Every step that main took, also one that a later step took back, because the web app may already have it.
if [ -z "$tag" ] || ! files="$(git -c core.quotePath=false log --first-parent -m --no-renames --name-only --format= "refs/tags/$tag..$commit" --)"; then
  echo true
elif [ -z "$files" ] || grep -qvE "$not_shipped" <<< "$files"; then
  echo true
else
  echo false
fi
