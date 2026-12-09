import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchHibpRange, parseRangeResponse, sha1Hex, splitSha1Hash } from '../web/src/crypto/hibp.js';

test('sha1Hex and splitSha1Hash produce standard HIBP 5-char prefix and 35-char suffix', async () => {
  const bytes = new TextEncoder().encode('password');
  const hex = await sha1Hex(bytes);
  bytes.fill(0);
  assert.equal(hex, '5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8');
  const { prefix, suffix } = splitSha1Hash(hex);
  assert.equal(prefix, '5BAA6');
  assert.equal(suffix, '1E4C9B93F3F0682250B6CF8331B7EE68FD8');
});

test('fetchHibpRange sends strictly a 5-character SHA-1 prefix and privacy headers', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      text: async () => '1E4C9B93F3F0682250B6CF8331B7EE68FD8:9954321\r\n00000000000000000000000000000000000:0\r\n',
    };
  };

  const body = await fetchHibpRange('5baa6', mockFetch);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.pwnedpasswords.com/range/5BAA6');
  assert.equal(calls[0].options.headers['Add-Padding'], 'true');
  assert.equal(calls[0].options.referrerPolicy, 'no-referrer');
  assert.equal(parseRangeResponse(body, '1E4C9B93F3F0682250B6CF8331B7EE68FD8'), 9954321);
  assert.equal(parseRangeResponse(body, '00000000000000000000000000000000000'), 0);
  assert.equal(parseRangeResponse(body, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), 0);
});

test('fetchHibpRange rejects full hashes, malformed prefixes, and non-OK responses', async () => {
  await assert.rejects(fetchHibpRange('5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8', async () => {}), /5-character/);
  await assert.rejects(fetchHibpRange('5BAA', async () => {}), /5-character/);
  await assert.rejects(fetchHibpRange('ZZZZZ', async () => {}), /5-character/);
  await assert.rejects(
    fetchHibpRange('5BAA6', async () => ({ ok: false, status: 503, text: async () => '' })),
    /503/,
  );
});
