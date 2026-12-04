export const verificationPeriod = 30_000;
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function parseTotp(value) {
  let secret = value.trim(), algorithm = 'SHA1', digits = '6', period = '30';
  if (/^otpauth:/i.test(secret)) {
    const uri = new URL(secret);
    if (uri.hostname !== 'totp' || uri.username || uri.password || uri.port) throw new Error('Invalid verification key');
    const params = uri.searchParams;
    secret = params.get('secret') ?? '';
    algorithm = (params.get('algorithm') ?? algorithm).toUpperCase();
    digits = params.get('digits') ?? digits;
    period = params.get('period') ?? period;
  }
  secret = secret.toUpperCase().replace(/\s/g, '').replace(/=+$/, '');
  if (!/^[A-Z2-7]{2,}$/.test(secret) || !['SHA1', 'SHA256', 'SHA512'].includes(algorithm) ||
      !['6', '8'].includes(digits) || !/^[0-9]+$/.test(period) || +period < 1 || +period > 2147483647) {
    throw new Error('Invalid verification key');
  }
  return { secret, algorithm, digits: Number(digits), period: Number(period) };
}

export async function verificationCode(value, now = Date.now()) {
  const { secret, algorithm, digits, period } = typeof value === 'string' ? parseTotp(value) : value;
  let bits = 0, buffer = 0, index = 0;
  const bytes = new Uint8Array(Math.floor(secret.length * 5 / 8));
  for (const character of secret) {
    buffer = (buffer << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = (buffer >> bits) & 255;
    }
  }
  let key;
  try {
    key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: algorithm.replace('SHA', 'SHA-') }, false, ['sign']);
  } finally {
    bytes.fill(0);
  }
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(Math.floor(now / (period * 1000))));
  const digest = new DataView(await crypto.subtle.sign('HMAC', key, counter));
  try {
    return String((digest.getUint32(digest.getUint8(digest.byteLength - 1) & 15) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
  } finally {
    new Uint8Array(digest.buffer).fill(0);
  }
}
