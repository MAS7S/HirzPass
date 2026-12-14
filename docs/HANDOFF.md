# HirzPass — Handoff

- Branch `feat/refine-vault-action-sheets` starts from `main` at `5a9e604`.
- The shared web interface uses the outlined cloud glyph ahead of Notifications and clears residual pointer button focus on resume while preserving keyboard focus.
- Secure notes, passkeys, passwords, cards and contacts use their reference action sheets. Passkey credential ID copying stays available in Passkeys details.
- Duplicate creates an independent encrypted contact and independently encrypted attachments in one storage transaction. Sharing grants remain attached to the source.
- Changes are in `web/`, `tests/pwa-e2e.py`, and this handoff. GitHub Actions `verify` gates the existing unified Web, Android and Windows release.
