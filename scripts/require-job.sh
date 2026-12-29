#!/usr/bin/env bash
# Waits for another job of this GitHub run and fails unless it succeeded. For a job that cannot stand in `needs`.
#
# Usage: require-job.sh JOB
set -euo pipefail

job="$1"
errors="$(mktemp)"
trap 'rm -f -- "$errors"' EXIT
for ((i=0; i<90; i++)); do
  # GitHub lists the job only when the jobs before it are done.
  if result="$(JOB="$job" gh api "repos/$GH_REPO/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" \
      --jq '.jobs[] | select(.name == env.JOB) | .conclusion // empty' 2> "$errors")"; then
    :
  elif grep -qE 'HTTP (401|403|404)' "$errors" && ! grep -qi 'rate limit' "$errors"; then
    # Asking again does not help. Anything else, such as a broken connection, may pass.
    echo "::error::GitHub does not show the jobs of this run: $(tr '\n' ' ' < "$errors")"
    exit 1
  else
    result=""
  fi
  case "$result" in
    '') sleep "${WAIT_SECONDS:-10}" ;;
    success) echo "$job: success"; exit 0 ;;
    *) echo "::error::$job: $result"; exit 1 ;;
  esac
done
echo "::error::$job did not finish in time."
exit 1
