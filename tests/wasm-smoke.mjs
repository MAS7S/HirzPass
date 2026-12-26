import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openRecordSummary } from '../extension/src/core/crypto.js';
import { formatRecoveryCode } from '../web/src/recovery-code.js';
import { usesUndeliveredEmail } from '../web/src/tools/undelivered-email.js';
import { test } from 'node:test';
import init, { RecordList, VaultSession, generatePassword, newRecordId } from '../web/wasm/vault.js';
import { verificationCode } from '../web/src/totp.js';
import { groupLetter } from '../web/src/storage/list-order.js';

const moduleBytes = await readFile(new URL('../web/wasm/vault_bg.wasm', import.meta.url));
await init({ module_or_path: moduleBytes });

const encode = (value) => new TextEncoder().encode(value);
const decode = (bytes) => new TextDecoder().decode(bytes);
const master = () => encode('\u0639\u0628\u0627\u0631\u0629 \u062a\u062c\u0631\u064a\u0628\u064a\u0629 \u0637\u0648\u064a\u0644\u0629 \u0644\u0641\u062a\u062d \u0627\u0644\u062e\u0632\u0646\u0629');

test('recovery reset rotates the header and replaces the code without reencrypting records', () => {
  const vault = VaultSession.create(master());
  const header = vault.headerJson();
  const id = newRecordId();
  const record = vault.sealRecord(id, 1, encode('{"title":"Recovery fixture"}'));
  vault.free();
  const previous = JSON.parse(VaultSession.issueRecovery(master(), header));
  const next = JSON.parse(VaultSession.prepareRecoveryReset(master(), header));
  const rotated = JSON.stringify(next.header);
  const envelope = JSON.stringify(next.envelope);
  assert.match(next.code, /^[2-9A-HJ-NP-Z]{4}(-[2-9A-HJ-NP-Z]{4}){5}$/);
  assert.ok(!JSON.stringify(next.envelope).includes(next.code));
  assert.equal(next.header.vaultId, JSON.parse(header).vaultId);
  assert.notEqual(rotated, header);
  assert.throws(() => VaultSession.recoverHeader(encode(previous.code), master(), rotated, envelope), /authentication failed/);
  const recovered = VaultSession.recoverHeader(encode(next.code), master(), rotated, envelope);
  const unlocked = VaultSession.unlock(master(), recovered);
  assert.equal(decode(unlocked.openRecord(id, record)), '{"title":"Recovery fixture"}');
  unlocked.free();
});

test('a recovery wrapper cannot be moved to another vault or relabelled', () => {
  const [one, two] = [VaultSession.create(master()), VaultSession.create(master())];
  const [header, other] = [one.headerJson(), two.headerJson()];
  one.free();
  two.free();
  const { code, envelope } = JSON.parse(VaultSession.issueRecovery(master(), header));
  const recover = (target, wrapper) => VaultSession.recoverHeader(encode(code), master(), target, JSON.stringify(wrapper));
  assert.ok(recover(header, envelope));
  assert.throws(() => recover(other, envelope), /authentication failed/);
  assert.throws(() => recover(header, { ...envelope, version: 1 }));
  assert.throws(() => recover(header, { ...envelope, version: 3 }), /version/);
});

test('a recovery code from an earlier release works until it is reset', async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/recovery-code-v1.json', import.meta.url), 'utf8'));
  const header = JSON.stringify(fixture.header);
  const typed = formatRecoveryCode(fixture.code).value;
  assert.equal(typed.length, 79);
  for (const code of [fixture.code, typed]) {
    const recovered = VaultSession.recoverHeader(encode(code), master(), header, JSON.stringify(fixture.envelope));
    const unlocked = VaultSession.unlock(master(), recovered);
    assert.equal(decode(unlocked.openRecord(fixture.record.id, JSON.stringify(fixture.record.envelope))),
      '{"title":"Old code fixture"}');
    unlocked.free();
  }
  const recovered = VaultSession.recoverHeader(encode(fixture.code), master(), header, JSON.stringify(fixture.envelope));
  const reset = JSON.parse(VaultSession.prepareRecoveryReset(master(), recovered));
  const recover = code => VaultSession.recoverHeader(encode(code), master(), JSON.stringify(reset.header),
    JSON.stringify(reset.envelope));
  assert.throws(() => recover(fixture.code), /authentication failed/);
  assert.ok(recover(reset.code.replaceAll('-', ' ').toLowerCase()));
});

test('typed recovery codes gain capitals and dashes and keep the caret in place', () => {
  const format = (text, caret) => {
    const next = formatRecoveryCode(text, caret);
    return `${next.value.slice(0, next.caret)}|${next.value.slice(next.caret)}`;
  };
  assert.equal(format('hsgf'), 'HSGF|');
  assert.equal(format('hsgfs'), 'HSGF-S|');
  assert.equal(format(' hsgf shsg–9gk8 '), 'HSGF-SHSG-9GK8|');
  assert.equal(format('HSGFSHSG', 4), 'HSGF|-SHSG');
  assert.equal(format('HSxGF-SHSG', 3), 'HSX|G-FSHS-G');
  assert.equal(format(''), '|');
  assert.equal(formatRecoveryCode('a'.repeat(200)).value.length, 79);
});

test('browser-target WASM creates, reopens and locks a vault', () => {
  const password = master();
  const vault = VaultSession.create(password);
  assert.ok(password.every((byte) => byte === 0));

  const id = newRecordId();
  assert.match(id, /^[0-9a-f]{32}$/);
  const account = '{"title":"\u062d\u0633\u0627\u0628 \u062a\u062c\u0631\u064a\u0628\u064a","password":"fixture"}';
  const payload = encode(account);
  const record = vault.sealRecord(id, 1, payload);
  assert.ok(payload.every((byte) => byte === 0));
  assert.doesNotMatch(record, /fixture/);
  const header = vault.headerJson();
  vault.lock();
  assert.equal(vault.isUnlocked(), false);
  assert.throws(() => vault.openRecord(id, record), /locked/);
  vault.free();

  const invalid = encode('different test password');
  assert.throws(() => VaultSession.unlock(invalid, header), /authentication failed/);
  assert.ok(invalid.every((byte) => byte === 0));
  const reopened = VaultSession.unlock(master(), header);
  const opened = reopened.openRecord(id, record);
  assert.equal(decode(opened), account);
  opened.fill(0);
  const deleted = reopened.sealDeletion(id, 2);
  assert.equal(reopened.openRecord(id, deleted), undefined);
  reopened.free();
});

test('browser-target WASM verifies a backup and generates password bytes', () => {
  const vault = VaultSession.create(master());
  const id = newRecordId();
  const source = vault.sealRecord(id, 1, encode('{"title":"Fixture"}'));
  const invalidPayload = encode('fixture');
  assert.throws(() => vault.sealRecord(id, 1.5, invalidPayload), /revision/);
  assert.ok(invalidPayload.every((byte) => byte === 0));
  assert.throws(() => vault.sealDeletion(id, 2 ** 32 + 2), /revision/);
  const backup = vault.exportBackup(JSON.stringify([{ id, envelope: JSON.parse(source) }]));
  vault.free();

  const reopened = VaultSession.importBackup(master(), backup);
  const payload = reopened.openRecord(id, source);
  assert.equal(decode(payload), '{"title":"Fixture"}');
  payload.fill(0);
  reopened.free();

  const incomplete = { ...JSON.parse(backup), records: [] };
  assert.throws(() => VaultSession.importBackup(master(), JSON.stringify(incomplete)), /authentication failed/);

  const generated = generatePassword(24, true, true, true, true);
  assert.throws(() => generatePassword(24.5, true, true, true, true), /8 to 256/);
  assert.equal(generated.length, 24);
  assert.match(decode(generated), /[A-Z]/);
  assert.match(decode(generated), /[a-z]/);
  assert.match(decode(generated), /[0-9]/);
  assert.match(decode(generated), /[^A-Za-z0-9]/);
  generated.fill(0);
});

test('old backups with saved email aliases still open unchanged', () => {
  const vault = VaultSession.create(master());
  const saved = [
    { type: 'emailMask', title: 'shop.abcdef12@hirzmask.app', alias: 'shop.abcdef12@hirzmask.app', forwardTo: 'me@example.com', active: true },
    { type: 'password', title: 'Shop', username: 'shop.abcdef12@hirzmask.app', password: 'fixture' },
    { type: 'contact', title: 'Contact', email: 'c.abcdef12@hirzmask.app' },
    { type: 'note', title: 'Note', notes: 'Used n.abcdef12@hirzmask.app' },
  ];
  const records = saved.map(item => {
    const id = newRecordId();
    return { id, envelope: JSON.parse(vault.sealRecord(id, 1, encode(JSON.stringify(item)))) };
  });
  const backup = vault.exportBackup(JSON.stringify(records));
  vault.free();

  const reopened = VaultSession.importBackup(master(), backup);
  records.forEach(({ id, envelope }, index) => {
    const opened = JSON.parse(decode(reopened.openRecord(id, JSON.stringify(envelope))));
    assert.deepEqual(opened, saved[index]);
    assert.equal(usesUndeliveredEmail(opened), true);
    const summary = openRecordSummary(reopened, id, envelope);
    assert.equal(summary.type, saved[index].type);
    assert.equal(summary.undeliveredEmail, true);
  });
  reopened.free();
});

test('passkey unlock consumes secrets and opens the password-protected vault', () => {
  const vault = VaultSession.create(master());
  const header = vault.headerJson();
  const id = newRecordId();
  const record = vault.sealRecord(id, 1, encode('{"title":"Passkey fixture"}'));
  vault.free();
  const prf = () => new Uint8Array(32).fill(3);
  const enrollmentSecret = prf();
  const password = master();
  const envelope = VaultSession.wrapForPasskey(enrollmentSecret, password, header);
  assert.ok(enrollmentSecret.every(byte => byte === 0));
  assert.ok(password.every(byte => byte === 0));
  const unlockSecret = prf();
  const reopened = VaultSession.unlockWithPasskey(unlockSecret, header, envelope);
  assert.ok(unlockSecret.every(byte => byte === 0));
  assert.equal(decode(reopened.openRecord(id, record)), '{"title":"Passkey fixture"}');
  reopened.free();
  const invalid = encode('incorrect fixture password');
  const invalidPrf = prf();
  assert.throws(() => VaultSession.wrapForPasskey(invalidPrf, invalid, header), /authentication failed/);
  assert.ok(invalid.every(byte => byte === 0) && invalidPrf.every(byte => byte === 0));
});

test('TOTP follows RFC 6238 time steps with six digits and preserves leading zeroes', async () => {
  const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(await verificationCode(seed, 59_000), '287082');
  assert.equal(await verificationCode(seed.toLowerCase(), 1_111_111_109_000), '081804');
  assert.equal(await verificationCode(seed, 1_111_111_111_000), '050471');
  await assert.rejects(verificationCode('X'));
});

test('the list has the same order and search results as the browser gives', () => {
  const titles = ['Zoo', 'apple', 'Apple', 'Äpfel', 'item 10', 'item 2', 'Item 1', 'école', 'Ecole', '1Bank', '10 Downing', '9 Lives', '_draft', '',
    'بنك', 'أحمد', 'احمد', 'إيميل', 'تجربة', 'ثلاجة', 'مُحمّد', 'محمد', 'ياسر', 'Ünal', 'über', 'straße', 'Strasse', 'ñandu', 'Nandu', '東京', 'Ωmega', 'я', 'a-b', 'a b', 'ab', '😀 fun'];
  for (const language of ['en', 'ar']) {
    const collator = new Intl.Collator(language, { sensitivity: 'base', numeric: true });
    const rows = titles.map(title => ({ letter: groupLetter(title, language), title, text: title, identifiers: 'Person@Example.test' }));
    const list = new RecordList();
    const bytes = encode(JSON.stringify(rows));
    const places = list.replace(bytes, language === 'ar');
    assert.ok(bytes.every(byte => byte === 0));
    for (const [one, first] of rows.entries()) for (const [two, second] of rows.entries()) {
      const expected = collator.compare(first.letter, second.letter) || collator.compare(first.title, second.title);
      assert.equal(Math.sign(places[one] - places[two]), Math.sign(expected), `${language}: "${first.title}" and "${second.title}"`);
    }
    const found = (terms, hide) => [...list.search(terms, hide)].map(at => titles[at]);
    for (const term of ['APPLE', 'item', 'محمد', 'ü', '1']) {
      assert.deepEqual(found([term], true), titles.filter(title => title.toLowerCase().includes(term.toLowerCase())));
    }
    assert.deepEqual(found(['item', '1'], true), ['item 10', 'Item 1']);
    assert.equal(found(['example.test'], false).length, titles.length);
    assert.equal(found(['example.test'], true).length, 0);
    list.free();
  }
});
