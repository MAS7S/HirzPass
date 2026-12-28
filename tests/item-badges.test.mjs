import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { BADGE_SHAPES } from '../extension/src/content/item-badge.js';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('items without a picture use the badges of Browse', async () => {
  const [workspace, app, style] = await Promise.all(['web/src/workspace.js', 'web/src/app.js', 'web/style.css'].map(read));
  for (const kind of ['password', 'passkey', 'note', 'card', 'contact', 'document', 'shared', 'folder', 'trash']) {
    assert.ok(workspace.includes(`['${kind}', 'browse.`) && workspace.includes(`'category-${kind}'`), kind);
    assert.ok(style.includes(`.icon-category-${kind} {`), kind);
  }
  // A document shows the drawing of its own type.
  for (const [kind, icon] of [['id', 'id'], ['passport', 'passport'], ['license', 'license'], ['contract', 'contract'], ['other', 'document']]) {
    assert.ok(workspace.includes(`${kind}: 'form-${icon}'`) && style.includes(`.icon-form-${icon} {`), kind);
  }
  assert.match(app, /function itemIcon\(info\)[^]{0,200}badgeOf\(/);
  assert.doesNotMatch(app + style, /item-icon-letter/);
});

test('the suggestions of the extension and of Android use the drawings of the app', async () => {
  for (const [kind, shapes] of Object.entries(BADGE_SHAPES)) {
    const app = await read(`web/icons/ui/icon-category-${kind}.svg`);
    const android = await read(`android/app/src/main/res/drawable/badge_${kind}.xml`);
    assert.equal(shapes.length, app.match(/<(circle|path) /g).length);
    for (const [, attributes] of shapes) {
      for (const [name, value] of Object.entries(attributes)) assert.ok(app.includes(`${name}="${value}"`), kind);
      if (attributes.d) assert.ok(android.includes(`android:pathData="${attributes.d}"`), kind);
    }
  }
});
