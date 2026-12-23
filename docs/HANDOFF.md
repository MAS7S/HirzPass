# HirzPass handoff

- Active goal: P0 session revocation, step 1 (experiment), branch `session-revocation-rules`. Draft PR, **do not merge** without the owner's decision. The owner approved `firestore.rules` changes for this experiment only.
- Question being tested: does Firestore expose `request.auth.token.auth_time`? Firebase documents the pattern for Realtime Database only.
- Changed files: `firestore.rules` (`currentSession`, `/users/{uid}/security/sessions`), `tests/session-revocation.test.mjs` (tokens issued by the Auth emulator, not mocked claims), `package.json` (`test:firestore` also starts the Auth emulator), this handoff.
- Behaviour is unchanged for accounts without a `sessions` document. No client writes that document yet.
- Merging deploys the rules to production. The emulator cannot prove production behaviour; that needs a separate Firebase project or an owner-approved check.
- Finding: issued tokens expose `auth_time` to Firestore rules in the emulator and older sessions are rejected at once. Refresh is NOT proven: the Auth emulator gives a refreshed token the account's latest sign-in, while the Firebase JS SDK reference says production keeps the original. Confirm on a real project before building UI.
- Two-strike rule: if `auth_time` does not work, stop and report to the owner before any other step.
- Do not start: app UI, extension check, memory work, or anything in `crates/`. The design is awaiting the owner's answers to its seven decisions.
