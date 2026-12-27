// Settings on a laptop: the rows of the phone page, under headings. Each row exists once and moves here and back.

export function createWideSettings(sections, find = id => sections.ownerDocument.getElementById(id)) {
  const places = [...sections.querySelectorAll('[data-rows]')].flatMap(group => group.dataset.rows.split(' ').map(id => {
    const row = find(id).closest('.setting-group > *');
    return { group, row, home: sections.ownerDocument.createComment(id) };
  }));
  let moved = false;
  return wide => {
    if (wide === moved) return;
    moved = wide;
    const focused = sections.ownerDocument.activeElement;
    for (const { group, row, home } of places) {
      if (wide) {
        row.replaceWith(home);
        group.append(row);
      } else home.replaceWith(row);
    }
    if (places.some(({ row }) => row.contains(focused))) focused.focus({ preventScroll: true });
  };
}
