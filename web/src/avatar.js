// The vault photo travels as an ordinary encrypted record, including in backups.
export const avatarId = '4869727a417661746172000000000001';

export const coverId = '4869727a7a436f766572000000000001';

export async function thumbnail(file) {
  if (!['image/png', 'image/webp', 'image/jpeg'].includes(file.type) || file.size > 8 * 1024 * 1024) throw Error();
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const width = Math.min(bitmap.width, bitmap.height);
    const draw = size => {
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext('2d');
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, (bitmap.width - width) / 2, (bitmap.height - width) / 2,
        width, width, 0, 0, canvas.width, canvas.height);
    };
    // Stay within the encrypted record limit without enlarging the source.
    for (const size of [512, 448, 384, 320, 256]) {
      draw(Math.max(1, Math.floor(Math.min(width, size))));
      for (const quality of [.92, .85, .75, .65]) {
        const image = canvas.toDataURL('image/webp', quality);
        if (image.startsWith('data:image/webp;base64,') && image.length <= 30000) return image;
      }
    }
    throw Error();
  } finally {
    bitmap.close();
  }
}

/** The whole saved photo at 4 times the size it is shown, never enlarged. Only for the screen: it is not saved. */
export async function smallPhoto(data, shown) {
  const image = new Image();
  image.src = data;
  await image.decode();
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, shown * 4 / Math.max(image.naturalWidth, image.naturalHeight));
  canvas.width = Math.round(image.naturalWidth * scale);
  canvas.height = Math.round(image.naturalHeight * scale);
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

// A device-only preview has a separate, non-exportable key. It cannot unlock vault records.
let database;
function previewDb() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('hirz-avatar-previews', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('photos');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { database = undefined; reject(request.error); };
  });
  return database;
}
async function previewEntry(id, mode, command) {
  const db = await previewDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('photos', mode);
    const req = command(tx.objectStore('photos'), id);
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error);
  });
}
export const removePreview = id => previewEntry(id, 'readwrite', (store, key) => store.delete(key));
export async function savePreview(id, photo) {
  if (!photo) return removePreview(id);
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(photo));
  await previewEntry(id, 'readwrite', store => store.put({ key, iv, bytes }, id));
}
export async function loadPreview(id) {
  const entry = await previewEntry(id, 'readonly', store => store.get(id));
  if (!entry) return '';
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: entry.iv }, entry.key, entry.bytes));
}
