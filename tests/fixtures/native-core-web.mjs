// Writes native-core-web.json: vaults with made-up data, sealed by the browser WASM. The native Android core must
// open them byte for byte. Keep the old file when the format has not changed, because it stands for the vaults that
// people already have. Run: node tests/fixtures/native-core-web.mjs
import { readFile, writeFile } from 'node:fs/promises';
import init, { VaultSession, newRecordId } from '../../web/wasm/vault.js';

const here = name => new URL(name, import.meta.url);
await init({ module_or_path: await readFile(here('../../web/wasm/vault_bg.wasm')) });
const encode = text => new TextEncoder().encode(text);
const base64url = bytes => Buffer.from(bytes).toString('base64url');

const password = 'عبارة تجريبية only for tests 😀';
const deviceSecret = () => new Uint8Array(32).fill(7);
const vault = VaultSession.create(encode(password));
const header = vault.headerJson();
const other = VaultSession.create(encode(password));

const records = [];
const add = (name, revision, text, id = newRecordId()) =>
  records.push({ name, id, envelope: vault.sealRecord(id, revision, encode(text)), text });
const account = (type, title, fields = {}) => JSON.stringify({ type, title, modifiedAt: 1766900000000, ...fields });

add('login', 1, account('password', 'Example', { username: 'person@example.test', password: 'made-up "quoted" \\ value',
  url: 'https://example.test', websites: ['https://www.example.test'], totp: 'GEZDGNBVGY3TQOJQ', categories: ['work'],
  passwordHistory: [{ password: 'older made-up value', changedAt: 1766800000000 }],
  customFields: [{ label: 'PIN', value: '0000', secret: true }],
  androidApps: [{ pkg: 'test.example', signature: 'AA', label: 'Example' }] }));
add('arabic and emoji', 2, account('note', 'ملاحظة تجريبية 😀', { notes: 'سطر أول\nline two\u2028\u0000 end 👩‍👩‍👧' }));
add('card', 1, account('card', 'Card', { cardholder: 'Made Up', cardNumber: '4242424242424242', expiry: '01/30', cardCode: '000' }));
add('folder', 1, account('folder', 'Folder'));
add('contact', 1, account('contact', 'Contact', { fullName: 'Made Up', email: 'person@example.test' }));
add('document', 1, account('document', 'Passport', { documentKind: 'passport', documentNumber: 'X0000000' }));
add('shared item', 1, account('sharedItem', 'Shared', { sourceType: 'password', payload: { password: 'made up' } }));
add('email alias', 1, account('emailMask', 'Alias', { alias: 'a@example.test', active: true }));
add('emergency contact', 1, account('emergencyContact', 'Helper', { contactEmail: 'b@example.test' }));
add('attachment part', 1, account('attachmentChunk', 'File', { parentId: 'p', attachmentId: 'a', index: 0, data: 'AAEC/w==' }));
add('vault photo', 1, account('avatar', 'Vault photo', { photo: 'data:image/webp;base64,AAEC' }));
add('fields of a later version', 3, account('later-type', 'Later', { laterField: { deep: [1, 2.5, null, true] }, big: 9007199254740993 }));
add('text that is not normalized', 1, '{ "title" : "e\u0301 \\u00e9" ,\t"order":2,"a":1 }\n');
add('smallest', 1, 'x');
add('highest revision', 4294967295, account('note', 'Last revision'));
add('largest', 1, account('note', 'Largest', { notes: '' }).replace('"notes":""', () => {
  const room = 32768 - encode(account('note', 'Largest', { notes: '' })).length;
  return `"notes":"${'0123456789abcdef'.repeat(2048).slice(0, room)}"`;
}));

// The web app keeps a passkey sealed inside its record. The sealed part is a record of its own, of plain bytes.
for (const [alg, name] of [[-7, 'ES256'], [-8, 'EdDSA']]) {
  const id = newRecordId();
  const { credentialId, sealedKey } = JSON.parse(vault.createSitePasskey(id, 'example.test', alg));
  add(`web passkey ${name}`, 1, account('password', 'Passkey', { username: 'person',
    siteKey: { rp: 'example.test', id: credentialId, handle: 'dXNlcg', keyId: id, sealedKey, createdAt: 1766900000000 } }), id);
  const sealed = JSON.stringify(sealedKey);
  records.push({ name: `web passkey ${name}, key`, id, envelope: sealed, bytes: base64url(vault.openRecord(id, sealed)) });
}
// Android keeps the key itself in the encrypted record.
add('Android passkey', 1, account('password', 'Passkey', { username: 'person', siteKey: { rp: 'example.test',
  id: base64url(new Uint8Array(32).fill(1)), handle: 'dXNlcg', alg: -7, scalar: base64url(new Uint8Array(32).fill(2)) } }));
const gone = newRecordId();
records.push({ name: 'deletion', id: gone, envelope: vault.sealDeletion(gone, 2), text: null });

const [{ id, envelope }] = records;
const parts = JSON.parse(envelope);
const flip = text => (text[0] === 'A' ? 'B' : 'A') + text.slice(1);
const changed = (name, fields, changedId = id) => ({ name, id: changedId, envelope: JSON.stringify({ ...parts, ...fields }) });
const refused = [
  changed('changed ciphertext', { ciphertext: flip(parts.ciphertext) }),
  changed('changed nonce', { nonce: flip(parts.nonce) }),
  changed('changed revision', { revision: 2 }),
  changed('revision zero', { revision: 0 }),
  changed('later format version', { version: 2 }),
  changed('unknown envelope field', { extra: 1 }),
  changed('padded nonce', { nonce: parts.nonce + '=' }),
  changed('cut ciphertext', { ciphertext: parts.ciphertext.slice(0, -4) }),
  changed('id of another record', {}, newRecordId()),
  changed('id in capitals', {}, id.toUpperCase().replace(/^[0-9]/, 'A')),
  { name: 'record of another vault', id, envelope: other.sealRecord(id, 1, encode('{"title":"Other"}')) },
  { name: 'not JSON', id, envelope: 'record' },
];

// A record from an earlier release, opened with its recovery code and given a password again.
const early = JSON.parse(await readFile(here('recovery-code-v1.json'), 'utf8'));
const earlyHeader = VaultSession.recoverHeader(encode(early.code), encode(password), JSON.stringify(early.header), JSON.stringify(early.envelope));

await writeFile(here('native-core-web.json'), JSON.stringify([
  { name: 'today', password, header, deviceSecret: base64url(deviceSecret()),
    deviceEnvelope: VaultSession.wrapForPasskey(deviceSecret(), encode(password), header), records, refused },
  { name: 'earlier release', password, header: earlyHeader, refused: [], records: [{ name: 'login', id: early.record.id,
    envelope: JSON.stringify(early.record.envelope), text: '{"title":"Old code fixture"}' }] },
], null, 1) + '\n');
