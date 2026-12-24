import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clearParsedImports,
  decodeImportBytes,
  detectImportDuplicates,
  detectImportFormat,
  parseBitwardenCsv,
  parseBitwardenJson,
  parseChromeCsv,
  parseCsv,
  parseImportFile,
} from '../web/src/import/importers.js';

test('decodeImportBytes handles UTF-8 BOM and UTF-16LE/BE encodings', () => {
  const utf8Bom = new Uint8Array([0xEF, 0xBB, 0xBF, 0x6E, 0x61, 0x6D, 0x65]);
  assert.equal(decodeImportBytes(utf8Bom), 'name');

  const utf16LeBom = new Uint8Array([0xFF, 0xFE, 0x6E, 0x00, 0x61, 0x00, 0x6D, 0x00, 0x65, 0x00]);
  assert.equal(decodeImportBytes(utf16LeBom), 'name');

  const utf16BeBom = new Uint8Array([0xFE, 0xFF, 0x00, 0x6E, 0x00, 0x61, 0x00, 0x6D, 0x00, 0x65]);
  assert.equal(decodeImportBytes(utf16BeBom), 'name');

  const utf16LeNoBom = new Uint8Array([0x6E, 0x00, 0x61, 0x00, 0x6D, 0x00, 0x65, 0x00]);
  assert.equal(decodeImportBytes(utf16LeNoBom), 'name');
});

test('parseCsv handles UTF-8 BOM, quoted commas, escaped quotes, and multiline notes', () => {
  const csv = '\uFEFFname,url,username,password,note\r\n'
    + '"Example, Inc.",https://example.com,alice@example.com,"p@ss""word","line 1\nline 2"\r\n\r\n';
  const rows = parseCsv(csv);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], ['Example, Inc.', 'https://example.com', 'alice@example.com', 'p@ss"word', 'line 1\nline 2']);
});

test('parseCsv supports semicolon and tab delimiters, Excel sep= directives, and leading blank lines', () => {
  const semicolonCsv = '\n\nsep=;\nname;url;username;password;note\n"Site;One";https://one.test;alice@one.test;pass1;note\n';
  const parsedSemicolon = parseImportFile(semicolonCsv, { fileName: 'chrome.csv' });
  assert.equal(parsedSemicolon.format, 'chrome-csv');
  assert.equal(parsedSemicolon.items.length, 1);
  assert.equal(parsedSemicolon.items[0].title, 'Site;One');

  const tabCsv = 'title\twebsite\temail\tpass\tcomments\nWork\thttps://work.test\tbob@work.test\tpw99\tmemo\n';
  const parsedTab = parseImportFile(tabCsv, { fileName: 'export.csv' });
  assert.equal(parsedTab.format, 'chrome-csv');
  assert.equal(parsedTab.items.length, 1);
  assert.equal(parsedTab.items[0].username, 'bob@work.test');
  assert.equal(parsedTab.items[0].password, 'pw99');
  assert.equal(parsedTab.items[0].notes, 'memo');
});

test('parseChromeCsv parses entries and falls back to URL host when title is blank', () => {
  const csv = [
    'name,url,username,password,note',
    'GitHub,https://github.com/login,dev@example.com,secret-pass-1,work account',
    ',https://mail.proton.me/,user2,secret-pass-2,',
  ].join('\n');
  const parsed = parseChromeCsv(csv);
  assert.equal(parsed.format, 'chrome-csv');
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].title, 'GitHub');
  assert.equal(parsed.items[0].username, 'dev@example.com');
  assert.equal(parsed.items[0].password, 'secret-pass-1');
  assert.equal(parsed.items[0].notes, 'work account');
  assert.equal(parsed.items[1].title, 'mail.proton.me');
});

test('parseBitwardenCsv parses logins, notes, favorites, folders, TOTP, and multiple URIs', () => {
  const csv = [
    'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp',
    'Work,1,login,Cloud Panel,admin note,,0,"https://panel.example.com,https://sso.example.com",admin,pw123,JBSWY3DPEHPK3PXP',
    'Personal,0,note,Recovery Codes,code-1,,,,',
    'Billing,0,card,Corp Card,,,,,,',
  ].join('\n');
  const parsed = parseBitwardenCsv(csv);
  assert.equal(parsed.format, 'bitwarden-csv');
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.skippedUnsupported, 1);
  assert.equal(parsed.items[0].favorite, true);
  assert.equal(parsed.items[0].folderName, 'Work');
  assert.equal(parsed.items[0].url, 'https://panel.example.com');
  assert.deepEqual(parsed.items[0].websites, ['https://sso.example.com']);
  assert.equal(parsed.items[0].totp, 'JBSWY3DPEHPK3PXP');
  assert.equal(parsed.items[1].type, 'note');
  assert.equal(parsed.items[1].notes, 'code-1');
});

test('parseBitwardenJson maps folders, logins, notes, cards, and rejects encrypted exports', () => {
  const json = JSON.stringify({
    encrypted: false,
    folders: [{ id: 'f1', name: 'Finance' }],
    items: [
      {
        type: 1,
        folderId: 'f1',
        favorite: true,
        name: 'Bank Login',
        notes: 'branch 4',
        login: {
          uris: [{ uri: 'https://bank.example.com' }, { uri: 'https://m.bank.example.com' }],
          username: 'user@bank.test',
          password: 'super-secret-password',
          totp: 'otpauth://totp/Bank:user?secret=JBSWY3DPEHPK3PXP',
        },
      },
      { type: 2, name: 'PIN Memo', notes: 'safe memo' },
      {
        type: 3,
        name: 'Travel Visa',
        card: { cardholderName: 'Tariq', number: '4111111111111111', expMonth: '4', expYear: '2029', code: '321' },
      },
      { type: 4, name: 'Identity' },
    ],
  });
  const parsed = parseBitwardenJson(json);
  assert.equal(parsed.format, 'bitwarden-json');
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.skippedUnsupported, 1);
  assert.equal(parsed.items[0].folderName, 'Finance');
  assert.equal(parsed.items[0].favorite, true);
  assert.deepEqual(parsed.items[0].websites, ['https://m.bank.example.com']);
  assert.equal(parsed.items[2].type, 'card');
  assert.equal(parsed.items[2].expiry, '04/29');

  assert.throws(() => parseBitwardenJson(JSON.stringify({ encrypted: true, items: [] })), /encryptedUnsupported/);
});

test('parseBitwardenJson keeps the date a password was last changed', () => {
  const day = date => `${date}T10:00:00.000Z`;
  const changed = entry => parseBitwardenJson(JSON.stringify({
    items: [{ type: 1, name: 'Site', login: { password: 'x' }, ...entry }],
  })).items[0].passwordChangedAt;
  assert.equal(changed({}), 0);
  assert.equal(changed({ revisionDate: 'soon', passwordHistory: [null, { lastUsedDate: 5 }] }), 0);
  assert.equal(changed({ revisionDate: day('2024-03-01') }), Date.parse(day('2024-03-01')));
  // A later edit of the item, such as its name, does not make the password newer.
  assert.equal(changed({
    revisionDate: day('2026-01-01'),
    passwordHistory: [{ lastUsedDate: day('2021-02-01') }, { lastUsedDate: day('2023-02-01') }],
  }), Date.parse(day('2023-02-01')));
});

test('detectImportFormat identifies Chrome CSV, Bitwarden CSV, and Bitwarden JSON', () => {
  assert.equal(detectImportFormat('passwords.csv', 'name,url,username,password\na,https://a.test,u,p'), 'chrome-csv');
  assert.equal(detectImportFormat('bw.csv', 'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n'), 'bitwarden-csv');
  assert.equal(detectImportFormat('bw.json', '{"items":[]}'), 'bitwarden-json');
  assert.throws(() => parseImportFile('{"other":true}', { fileName: 'other.json' }), /unsupportedFormat/);
  assert.throws(() => parseImportFile('random,columns\n1,2', { fileName: 'bad.csv' }), /unsupportedFormat/);
});

test('detectImportDuplicates detects duplicates by host+username or title and ignores trashed or conflicted items', () => {
  const existing = [
    { id: '1', info: { type: 'password', title: 'GitHub', url: 'https://www.github.com/login', websites: [], username: 'dev@example.com', trashed: false } },
    { id: '2', info: { type: 'password', title: 'Deleted Site', url: 'https://old.example.com', websites: [], username: 'old@example.com', trashed: true } },
    { id: '3', info: { type: 'note', title: 'Recovery Memo', trashed: false } },
    { id: '4', conflict: { envelope: {} }, info: { type: 'password', title: 'Conflicted Site', url: 'https://conf.example.com', websites: [], username: 'c@example.com', trashed: false } },
  ];
  const incoming = [
    { type: 'password', title: 'GitHub Work', url: 'https://github.com/settings', websites: [], username: 'DEV@example.com', password: 'abc' },
    { type: 'password', title: 'Deleted Site', url: 'https://old.example.com', websites: [], username: 'old@example.com', password: 'xyz' },
    { type: 'note', title: 'recovery memo', notes: 'new body' },
    { type: 'password', title: 'Brand New', url: 'https://fresh.example.com', websites: [], username: 'me', password: '123' },
    { type: 'password', title: 'Conflicted Site', url: 'https://conf.example.com', websites: [], username: 'c@example.com', password: '999' },
  ];
  const classified = detectImportDuplicates(incoming, existing, 'skip');
  assert.equal(classified[0].duplicateOf.id, '1');
  assert.equal(classified[0].matchReason, 'urlUsername');
  assert.equal(classified[0].resolution, 'skip');
  assert.equal(classified[1].duplicateOf, null);
  assert.equal(classified[1].resolution, 'create');
  assert.equal(classified[2].duplicateOf.id, '3');
  assert.equal(classified[2].matchReason, 'title');
  assert.equal(classified[3].duplicateOf, null);
  assert.equal(classified[4].duplicateOf, null);
});

test('clearParsedImports wipes temporary parsed strings and truncates arrays', () => {
  const parsed = parseChromeCsv('name,url,username,password\nSite,https://a.test,alice,top-secret');
  const entries = detectImportDuplicates(parsed.items, [], 'skip');
  const itemRef = entries[0].item;
  clearParsedImports(entries);
  assert.equal(entries.length, 0);
  assert.equal(itemRef.password, '');
  assert.equal(itemRef.username, '');
  assert.equal(itemRef.title, '');
  assert.equal(itemRef.url, '');
});
