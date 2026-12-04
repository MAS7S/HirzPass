import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTotp, verificationCode } from '../web/src/totp.js';

const keys = {
  SHA1: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
  SHA256: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA',
  SHA512: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA',
};
const vectors = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

test('RFC 6238 Appendix B generates every SHA-1, SHA-256 and SHA-512 vector', async () => {
  for (const [seconds, ...expected] of vectors) {
    for (const [index, [algorithm, secret]] of Object.entries(keys).entries()) {
      const uri = `otpauth://totp/Fixture?secret=${secret}&algorithm=${algorithm}&digits=8`;
      assert.equal(await verificationCode(uri, seconds * 1000), expected[index]);
    }
  }
});

test('legacy Base32 uses SHA-1, six digits and 30 seconds', async () => {
  const value = keys.SHA1.toLowerCase().replace(/.{4}/g, '$& ') + '=';
  assert.equal(await verificationCode(value, 59000), '287082');
  assert.equal(await verificationCode(`otpauth://totp/Fixture?secret=${keys.SHA1}&period=60`, 118000), '287082');
});

test('rejects HOTP and unsupported verification settings', () => {
  for (const value of ['otpauth://hotp/Fixture?secret=ABCD', 'otpauth://totp/Fixture?secret=ABCD&digits=7',
    'otpauth://totp/Fixture?secret=ABCD&period=0', 'otpauth://totp/Fixture?secret=ABCD&algorithm=MD5',
    'otpauth://totp/Fixture?secret=A1']) {
    assert.throws(() => parseTotp(value));
  }
});
