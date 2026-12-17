# HirzPass handoff

- Active goal — reliable native badge unlock and one-shot passkey prompts on codex/native-unlock-reliability.
- Changed files — extension background index, passkey ports and decisions, session manager, content index, overlay, passkey prompt, popup translations and extension security tests.
- Native availability caches positive results for five minutes and failures for three seconds. Bounded native ports and session guards reject stale responses.
- Badge remount, early click guard, read retry and localized invalid-context notice implemented. No automatic retries of native consent.
- Locked passkey prompts auto-unlock once. Assertions select one, list many or delegate zero. Registration requires explicit Save.
- Local web and production extension builds passed. All 92 local tests passed including 27 extension tests. CI WASM rerun passed 50/50.
- All 18 extension bundle files matched the main checkout. Native transport and Windows Hello were simulated. Physical device validation remains.
- Next tier — Tier 4 independent review and CI. Ask the owner before merging, then sync main and rebuild the extension.
