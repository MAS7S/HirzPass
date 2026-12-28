export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_ITEM = 5;
export const MAX_ITEM_ATTACHMENTS_BYTES = 5 * 1024 * 1024;
export const ATTACHMENT_CHUNK_BYTES = 15 * 1024;

export function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function sanitizeAttachmentName(name) {
  if (typeof name !== 'string') return 'attachment.bin';
  const base = name.split(/[/\\]/).pop() ?? '';
  const cleaned = base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '').replace(/^\.+/, '').trim().slice(0, 120);
  return cleaned || 'attachment.bin';
}

export function sanitizeMimeType(mimeType) {
  if (typeof mimeType !== 'string') return 'application/octet-stream';
  const clean = mimeType.trim().toLowerCase().slice(0, 120);
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(clean) ? clean : 'application/octet-stream';
}

export async function sha256Hex(uint8Array) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', uint8Array));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

export function sanitizeAttachmentsMetadata(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.id !== 'string' || !entry.id) continue;
    if (!Array.isArray(entry.chunkIds) || !entry.chunkIds.length) continue;
    const size = Number.isSafeInteger(entry.size) && entry.size > 0 ? entry.size : 0;
    if (!size || size > MAX_ATTACHMENT_BYTES) continue;
    out.push({
      id: entry.id.slice(0, 64),
      name: sanitizeAttachmentName(entry.name),
      mimeType: sanitizeMimeType(entry.mimeType),
      size,
      sha256: typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(entry.sha256) ? entry.sha256.toLowerCase() : '',
      chunkIds: entry.chunkIds.filter(id => typeof id === 'string' && id.length > 0),
      createdAt: Number.isSafeInteger(entry.createdAt) && entry.createdAt >= 0 ? entry.createdAt : 0,
    });
    if (out.length >= MAX_ATTACHMENTS_PER_ITEM) break;
  }
  return out;
}

export async function splitAttachmentIntoChunks(bytes, { parentId, attachmentId, idGenerator }) {
  if (!(bytes instanceof Uint8Array)) throw new Error('Attachment bytes must be Uint8Array');
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error('Attachment size exceeds allowed limit');
  }
  if (typeof parentId !== 'string' || !parentId || typeof attachmentId !== 'string' || !attachmentId) {
    throw new Error('Missing attachment identifiers');
  }
  if (typeof idGenerator !== 'function') throw new Error('Missing idGenerator');

  const sha256 = await sha256Hex(bytes);
  const chunks = [];
  for (let offset = 0, index = 0; offset < bytes.byteLength; offset += ATTACHMENT_CHUNK_BYTES, index++) {
    const slice = bytes.subarray(offset, Math.min(offset + ATTACHMENT_CHUNK_BYTES, bytes.byteLength));
    const id = await idGenerator();
    chunks.push({
      id,
      record: {
        type: 'attachmentChunk',
        title: 'Attachment chunk',
        parentId,
        attachmentId,
        index,
        data: toBase64(slice),
      },
    });
  }
  return { sha256, size: bytes.byteLength, chunks };
}

export async function reassembleAttachmentChunks(chunkRecords, expectedSha256, expectedSize) {
  if (!Array.isArray(chunkRecords) || !chunkRecords.length) {
    throw new Error('Missing attachment chunks');
  }
  const sorted = [...chunkRecords].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const decodedParts = [];
  let totalSize = 0;
  for (let i = 0; i < sorted.length; i++) {
    const chunk = sorted[i];
    if (!chunk || chunk.index !== i || typeof chunk.data !== 'string') {
      throw new Error('Corrupt attachment chunk sequence');
    }
    const bytes = fromBase64(chunk.data);
    decodedParts.push(bytes);
    totalSize += bytes.byteLength;
  }
  if (Number.isSafeInteger(expectedSize) && expectedSize > 0 && totalSize !== expectedSize) {
    for (const part of decodedParts) part.fill(0);
    throw new Error('Attachment size mismatch');
  }
  const output = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of decodedParts) {
    output.set(part, cursor);
    cursor += part.byteLength;
    part.fill(0);
  }
  if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
    throw new Error('Missing or invalid expected attachment SHA-256');
  }
  const actualSha256 = await sha256Hex(output);
  if (actualSha256 !== expectedSha256.toLowerCase()) {
    output.fill(0);
    throw new Error('Attachment integrity verification failed');
  }
  return output;
}
