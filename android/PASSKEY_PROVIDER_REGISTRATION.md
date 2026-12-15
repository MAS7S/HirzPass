# HirzPass provider identity

New Android passkeys identify the provider with AAGUID
`8f92fe5b-d775-4f7b-856c-e3c4187bb608`.
Keep it stable across releases. Credentials previously registered with the
all-zero AAGUID remain valid and retain the identity stored by the website.

The AAGUID does not carry the text "HirzPass". Websites resolve it using their
provider metadata. The Android service label identifies HirzPass in Android's
provider UI separately.

## Registration pending

As checked on December 3, 2026, the community AAGUID list no longer accepts
submissions. Follow its current consumer credential manager migration guide:

https://github.com/passkeydeveloper/passkey-authenticator-aaguids/wiki/FIDO-MDS-Migration

The application owner must register at https://mymds.fidoalliance.org/register,
accept the applicable terms, and obtain account approval. In Metadata Management,
use the current "Sample FIDO2 Non-CTAP" template and populate:

- AAGUID: `8f92fe5b-d775-4f7b-856c-e3c4187bb608`
- Friendly name (en-US): `HirzPass`
- Friendly name (ar): `حرز`
- Description: `HirzPass Android credential provider supporting ES256, EdDSA and RS256 passkeys.`
- Authentication algorithms include P-256 ECDSA with SHA-256, Ed25519, and
  RSA-2048 PKCS#1 v1.5 with SHA-256. Use the current template's registry values.
- Provider logos: the owned HirzPass artwork in the format required by FIDO.

This file records preparation, not an approved metadata entry or certification.
Website adoption, caching, and treatment of self-reported AAGUIDs determine
whether the friendly name is displayed. No update can change the AAGUID already
stored by a website for an existing credential.
