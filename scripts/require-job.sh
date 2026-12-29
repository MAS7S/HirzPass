#!/usr/bin/env bash
# Waits for another job of this GitHub run and fails unless it succeeded. For a job that cannot stand in `needs`.
#
# Usage: require-job.sh JOB
set -euo pipefail

job="$1"
for ((i=0; i<90; i++)); do
  # GitHub lists the job only when the jobs before it are done. A question without an answer is asked again.
  result="$(gh api "repos/$GH_REPO/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" \
    --jq ".jobs[] | select(.name == \"$job\") | .conclusion // empty")" || result=""
  case "$result" in
    '') sleep "${WAIT_SECONDS:-10}" ;;
    success) echo "$job: success"; exit 0 ;;
    *) echo "::error::$job: $result"; exit 1 ;;
  esac
done
echo "::error::$job did not finish in time."
exit 1
