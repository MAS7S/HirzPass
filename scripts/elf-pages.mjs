// Checks that a 64-bit Android library loads on a phone with memory pages of 16 KB.

const PAGE = 16 * 1024;
const HEADER = 64;
const PROGRAM_HEADER = 56;
const SHARED_LIBRARY = 3;
const LOADED = 1;

/** Throws when the file is not a sound 64-bit little-endian library, or needs smaller pages. */
export function checkPages(file) {
  const require = (sound, problem) => { if (!sound) throw new Error(problem); };
  require(file.length >= HEADER && file.readUInt32BE(0) === 0x7f454c46, 'not an ELF file');
  require(file[4] === 2 && file[5] === 1, 'not a 64-bit little-endian ELF file');
  require(file.readUInt16LE(16) === SHARED_LIBRARY, 'not a shared library');
  const [start, size, count] = [file.readBigUInt64LE(32), file.readUInt16LE(54), file.readUInt16LE(56)];
  // The largest number means that the real one is somewhere else. No library here has that many.
  require(size === PROGRAM_HEADER && count > 0 && count < 0xffff, 'no valid program headers');
  require(start >= HEADER && start + BigInt(size * count) <= file.length, 'the program headers are outside the file');

  const parts = Array.from({ length: count }, (_, at) => file.subarray(Number(start) + at * size, Number(start) + (at + 1) * size))
    .filter(part => part.readUInt32LE(0) === LOADED);
  require(parts.length > 0, 'nothing in it is loaded');
  for (const part of parts) {
    const [offset, address, fileSize, memorySize, align] = [8, 16, 32, 40, 48].map(at => part.readBigUInt64LE(at));
    require(offset + fileSize <= file.length, 'a loaded part is outside the file');
    require(memorySize >= fileSize, 'a loaded part is larger than its memory');
    require(align >= PAGE && (align & (align - 1n)) === 0n, `a loaded part is aligned to ${align} bytes, not to 16 KB`);
    require(address % BigInt(PAGE) === offset % BigInt(PAGE), 'a loaded part does not fit pages of 16 KB');
  }
}
