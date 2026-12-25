import { readFile } from 'node:fs/promises';

const CLIENT_ID = /^[0-9]+-[a-z0-9-]+\.apps\.googleusercontent\.com$/i;

// The public OAuth client ID that Google sign-in in the extension needs. A build without it
// must stop: the extension would load normally and only fail when someone tries to sign in.
export async function readGoogleClientId({ env = process.env, file = 'extension/google-oauth.json' } = {}) {
  const override = (env.GOOGLE_OAUTH_CLIENT_ID || env.HIRZ_EXTENSION_GOOGLE_CLIENT_ID || '').trim();
  if (override) {
    if (!CLIENT_ID.test(override)) {
      throw new Error('GOOGLE_OAUTH_CLIENT_ID must be a valid Google OAuth client ID.');
    }
    return override;
  }

  let config;
  try {
    config = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`The Google OAuth client ID is missing: ${file} could not be read. Google sign-in in the extension needs it.`, { cause: error });
  }
  // Everything in the extension is public, so nothing but the client ID may be added to this file.
  if (Object.keys(config ?? {}).some(key => key !== 'clientId')) {
    throw new Error(`${file} must contain only the public "clientId". Never add a client secret, key or password.`);
  }
  if (typeof config?.clientId !== 'string' || !CLIENT_ID.test(config.clientId)) {
    throw new Error(`The Google OAuth client ID is missing or not valid in ${file}. Google sign-in in the extension needs it.`);
  }
  return config.clientId;
}
