// Messages between the pages and the background worker carry text only, so bytes travel as base64.
export function pack(value) {
  if (!(value instanceof Uint8Array)) return value;
  let text = '';
  for (const byte of value) text += String.fromCharCode(byte);
  return { bytes: btoa(text) };
}

export const isPacked = value => Boolean(value && typeof value === 'object' && typeof value.bytes === 'string'
  && Object.keys(value).length === 1);

export const unpack = value => isPacked(value) ? Uint8Array.from(atob(value.bytes), char => char.charCodeAt(0)) : value;
