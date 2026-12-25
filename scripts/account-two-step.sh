#!/usr/bin/env bash
# Owner tool for the second sign-in step of HirzPass accounts. Run it in Google Cloud Shell.
#   scripts/account-two-step.sh PROJECT status          show whether the project accepts authenticator apps
#   scripts/account-two-step.sh PROJECT enable          accept authenticator apps (needs the Identity Platform upgrade)
#   scripts/account-two-step.sh PROJECT reset EMAIL     remove the second step of a user who lost their phone and setup key
#   scripts/account-two-step.sh PROJECT check           try the setup with a temporary account, which is deleted at the end
# Reset only after checking who is asking: it leaves the account protected by its first sign-in step alone.
set -euo pipefail
project=${1:?project id}; command=${2:?status, enable, check or reset}
api=${HIRZ_IDENTITY_API:-https://identitytoolkit.googleapis.com}
token=${HIRZ_IDENTITY_TOKEN:-$(gcloud auth print-access-token)}

call() {
  curl --fail-with-body --silent --show-error -X "$1" "$api/$2" -H "Authorization: Bearer $token" \
    -H "X-Goog-User-Project: $project" -H 'Content-Type: application/json' ${3:+--data "$3"}
}

# Prints only the answers of the service, never a key, code or token.
check_setup=$(cat <<'PYTHON'
import base64, hashlib, hmac, json, os, secrets, struct, sys, time
from datetime import datetime, timezone
from urllib.error import HTTPError
from urllib.request import Request, urlopen

config, project, api = json.load(sys.stdin), os.environ['HIRZ_PROJECT'], os.environ['HIRZ_API']


def send(path, body, owner=False):
    headers = {'Content-Type': 'application/json'}
    if owner:
        headers |= {'Authorization': 'Bearer ' + os.environ['HIRZ_TOKEN'], 'X-Goog-User-Project': project}
    else:
        path += '?key=' + config['key']
        headers['Referer'] = f'https://{project}.firebaseapp.com/'
    try:
        with urlopen(Request(f'{api}/{path}', json.dumps(body).encode(), headers), timeout=30) as response:
            return json.load(response), 'accepted'
    except HTTPError as error:
        text = error.read().decode(errors='replace')
        try:
            return None, json.loads(text)['error']['message']
        except (ValueError, KeyError, TypeError):
            return None, f'HTTP {error.code}'


def need(step, answer):
    result, message = answer
    if result is None:
        raise SystemExit(f'{step}: {message}')
    return result


def code_at(key, step=0):
    counter = struct.pack('>Q', int(time.time()) // 30 + step)
    digest = hmac.new(base64.b32decode(key + '=' * (-len(key) % 8)), counter, hashlib.sha1).digest()
    start = digest[-1] & 15
    return f'{(struct.unpack(">I", digest[start:start + 4])[0] & 0x7fffffff) % 1000000:06d}'


email, password = f'two-step-check-{secrets.token_hex(6)}@example.com', 'Aa1!' + secrets.token_hex(16)
account = need('Temporary account', send(f'v1/projects/{project}/accounts',
               {'email': email, 'password': password, 'emailVerified': True}, owner=True))['localId']
try:
    login = need('Sign-in', send('v1/accounts:signInWithPassword',
                 {'email': email, 'password': password, 'returnSecureToken': True}))['idToken']
    for name in ('wrong code', 'right code'):
        setup = need('Start of the setup', send('v2/accounts/mfaEnrollment:start',
                     {'idToken': login, 'totpEnrollmentInfo': {}}))['totpSessionInfo']
        key = setup['sharedSecretKey']
        if name == 'wrong code':
            limit = datetime.fromisoformat(setup['finalizeEnrollmentTime'][:19]).replace(tzinfo=timezone.utc)
            print('Time to finish the setup:', round((limit - datetime.now(timezone.utc)).total_seconds()), 'seconds')
            print('Code:', setup.get('hashingAlgorithm'), setup.get('verificationCodeLength'), 'digits,', setup.get('periodSec'), 'seconds')
            near = [code_at(key, step) for step in range(-2, 4)]
            code = next(value for value in ('000000', '111111', '222222', '333333', '444444', '555555', '666666')
                        if value not in near)
        else:
            code = code_at(key)
        print(f'Answer to a {name}:', send('v2/accounts/mfaEnrollment:finalize', {'idToken': login,
              'displayName': 'Authenticator app', 'totpVerificationInfo': {'sessionInfo': setup['sessionInfo'], 'verificationCode': code}})[1])
finally:
    print('Temporary account deleted:', send(f'v1/projects/{project}/accounts:delete', {'localId': account}, owner=True)[1])
PYTHON
)

case $command in
  status) call GET "admin/v2/projects/$project/config" | jq '.mfa // "off"' ;;
  enable)
    current=$(call GET "admin/v2/projects/$project/config" | jq '.mfa // {}')
    # Keep any other second factor settings. One neighbouring 30-second code is accepted for clocks that are slightly off.
    body=$(jq -n --argjson mfa "$current" '{mfa: ($mfa + {providerConfigs: [{state: "ENABLED", totpProviderConfig: {adjacentIntervals: 1}}]})}')
    call PATCH "admin/v2/projects/$project/config?updateMask=mfa" "$body" | jq '.mfa' ;;
  check)
    call GET "admin/v2/projects/$project/config" \
      | jq '{key: .client.apiKey}' \
      | HIRZ_API=$api HIRZ_TOKEN=$token HIRZ_PROJECT=$project python3 -c "$check_setup" ;;
  reset)
    email=${3:?email address}
    id=$(call POST "v1/projects/$project/accounts:lookup" "$(jq -n --arg email "$email" '{email: [$email]}')" | jq -er '.users[0].localId') \
      || { echo "No account with this email." >&2; exit 1; }
    call POST "v1/projects/$project/accounts:update" "$(jq -n --arg id "$id" '{localId: $id, mfa: {}}')" >/dev/null
    echo "Removed the second step of $email." ;;
  *) echo "Unknown command: $command" >&2; exit 2 ;;
esac
