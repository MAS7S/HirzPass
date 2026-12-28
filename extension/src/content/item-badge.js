const SVG_NS = 'http://www.w3.org/2000/svg';

// The Browse badges of the app (web/icons/ui/icon-category-*.svg). A website cannot load
// files of the extension, so the drawings are kept here; a test compares them with the app's.
export const BADGE_SHAPES = {
  password: [
    ['path', { 'fill-rule': 'evenodd', d: 'M24.5 12.1a12.4 12.4 0 1 0 0 24.8 12.4 12.4 0 0 0 0-24.8Zm0 7.9a3.6 3.6 0 0 1 1.3 6.96V30a1.3 1.3 0 0 1-2.6 0v-3.04A3.6 3.6 0 0 1 24.5 20Z' }],
  ],
  passkey: [
    ['circle', { cx: '19.5', cy: '19.6', r: '4.3' }],
    ['path', { d: 'M19.5 25.4c4.1 0 7.2 3 7.2 6 0 2.4-2.9 3.3-7.2 3.3s-7.2-.9-7.2-3.3c0-3 3.1-6 7.2-6Z' }],
    ['path', { 'fill-rule': 'evenodd', d: 'M31.7 15.5a5.4 5.4 0 1 0 0 10.8 5.4 5.4 0 0 0 0-10.8Zm0 3.4a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z' }],
    ['path', { d: 'M29.4 24.9H34v1.7l-1.1 1.5 1 1a1.2 1.2 0 0 1 .35.85v1.35a1.6 1.6 0 0 1-.4 1.05L32.2 34.4a.65.65 0 0 1-1 0l-1.4-1.5a1.5 1.5 0 0 1-.4-1Z' }],
  ],
};

export function createItemBadge(item) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [name, value] of Object.entries({ viewBox: '0 0 49 49', width: '32', height: '32', fill: '#0d5d7b',
    class: 'hirz-dd-badge', 'aria-hidden': 'true' })) {
    svg.setAttribute(name, value);
  }
  for (const [tag, attributes] of BADGE_SHAPES[item.passkey ? 'passkey' : 'password']) {
    const shape = document.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attributes)) shape.setAttribute(name, value);
    svg.append(shape);
  }
  return svg;
}
