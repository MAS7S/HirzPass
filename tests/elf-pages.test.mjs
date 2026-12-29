import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPages } from '../scripts/elf-pages.mjs';

/** A minimal library with these loaded parts. `edit` changes the finished file. */
function library(parts = [{}, { offset: 0x4100, address: 0x8100 }], edit = () => {}) {
  const file = Buffer.alloc(0x5000);
  file.write('\x7fELF\x02\x01\x01', 'latin1');
  file.writeUInt16LE(3, 16);
  file.writeBigUInt64LE(64n, 32);
  file.writeUInt16LE(56, 54);
  file.writeUInt16LE(parts.length, 56);
  for (const [row, { type = 1, offset = 0, address = 0, size = 0x100, memory = size, align = 0x4000 }] of parts.entries()) {
    const at = 64 + row * 56;
    file.writeUInt32LE(type, at);
    for (const [field, value] of [[8, offset], [16, address], [32, size], [40, memory], [48, align]]) file.writeBigUInt64LE(BigInt(value), at + field);
  }
  edit(file);
  return file;
}

test('a library for pages of 16 KB or more is accepted', () => {
  checkPages(library());
  checkPages(library([{ align: 0x10000 }, { type: 2, align: 8 }]));
});

test('a library for smaller pages is refused', () => {
  for (const align of [0, 1, 0x1000, 0x2000]) assert.throws(() => checkPages(library([{}, { align }])), /not to 16 KB/);
  assert.throws(() => checkPages(library([{ align: 0x6000 }])), /not to 16 KB/);
  assert.throws(() => checkPages(library([{ offset: 0x1000, address: 0x2000 }])), /does not fit/);
});

test('a broken file is refused with a clear reason', () => {
  assert.throws(() => checkPages(Buffer.alloc(0)), /not an ELF/);
  assert.throws(() => checkPages(Buffer.from('not a library'.repeat(20))), /not an ELF/);
  assert.throws(() => checkPages(library().subarray(0, 63)), /not an ELF/);
  assert.throws(() => checkPages(library(undefined, file => { file[4] = 1; })), /64-bit little-endian/);
  assert.throws(() => checkPages(library(undefined, file => { file[5] = 2; })), /64-bit little-endian/);
  assert.throws(() => checkPages(library(undefined, file => file.writeUInt16LE(2, 16))), /shared library/);
  assert.throws(() => checkPages(library(undefined, file => file.writeUInt16LE(32, 54))), /program headers/);
  assert.throws(() => checkPages(library([])), /program headers/);
  assert.throws(() => checkPages(library(undefined, file => file.writeUInt16LE(0xffff, 56))), /program headers/);
  assert.throws(() => checkPages(library(undefined, file => file.writeUInt16LE(0xfffe, 56))), /outside the file/);
  for (const start of [0n, 0x5000n, 2n ** 64n - 1n]) {
    assert.throws(() => checkPages(library(undefined, file => file.writeBigUInt64LE(start, 32))), /outside the file/);
  }
  assert.throws(() => checkPages(library([{ type: 2 }])), /nothing in it is loaded/);
  assert.throws(() => checkPages(library([{ size: 0x6000 }])), /outside the file/);
  assert.throws(() => checkPages(library([{ memory: 0xff }])), /larger than its memory/);
  checkPages(library([{ memory: 0x9000 }]));
});
