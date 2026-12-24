#!/usr/bin/env bash
# Owner tool for the second sign-in step of HirzPass accounts. Run it in Google Cloud Shell.
#   scripts/account-two-step.sh PROJECT status          show whether the project accepts authenticator apps
#   scripts/account-two-step.sh PROJECT enable          accept authenticator apps (needs the Identity Platform upgrade)
#   scripts/account-two-step.sh PROJECT reset EMAIL     remove the second step of a user who lost their phone and setup key
# Reset only after checking who is asking: it leaves the account protected by its first sign-in step alone.
set -euo pipefail
project=${1:?project id}; command=${2:?status, enable or reset}
api=${HIRZ_IDENTITY_API:-https://identitytoolkit.googleapis.com}
token=${HIRZ_IDENTITY_TOKEN:-$(gcloud auth print-access-token)}

call() {
  curl --fail-with-body --silent --show-error -X "$1" "$api/$2" -H "Authorization: Bearer $token" \
    -H "X-Goog-User-Project: $project" -H 'Content-Type: application/json' ${3:+--data "$3"}
}

case $command in
  status) call GET "admin/v2/projects/$project/config" | jq '.mfa // "off"' ;;
  enable)
    current=$(call GET "admin/v2/projects/$project/config" | jq '.mfa // {}')
    # Keep any other second factor settings. One neighbouring 30-second code is accepted for clocks that are slightly off.
    body=$(jq -n --argjson mfa "$current" '{mfa: ($mfa + {providerConfigs: [{state: "ENABLED", totpProviderConfig: {adjacentIntervals: 1}}]})}')
    call PATCH "admin/v2/projects/$project/config?updateMask=mfa" "$body" | jq '.mfa' ;;
  reset)
    email=${3:?email address}
    id=$(call POST "v1/projects/$project/accounts:lookup" "$(jq -n --arg email "$email" '{email: [$email]}')" | jq -er '.users[0].localId') \
      || { echo "No account with this email." >&2; exit 1; }
    call POST "v1/projects/$project/accounts:update" "$(jq -n --arg id "$id" '{localId: $id, mfa: {}}')" >/dev/null
    echo "Removed the second step of $email." ;;
  *) echo "Unknown command: $command" >&2; exit 2 ;;
esac
