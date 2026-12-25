"""Render every app icon from the logo files in web/icons/logo.

Run it only after changing those files: python scripts/build-icons.py
Needs Playwright with Chromium, like the browser tests.
"""
import base64
import re
import struct
import zlib
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
LOGO = ROOT / "web/icons/logo"
WEB = ROOT / "web/icons"
RES = ROOT / "android/app/src/main/res"
WINDOWS = ROOT / "src-tauri/icons"
DENSITIES = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}

# Draws at several times the size and averages, so that small icons are not jagged.
RENDER = """async ([source, size]) => {
  const image = new Image();
  image.src = source;
  await image.decode();
  const scale = Math.max(4, Math.floor(512 / size)), big = size * scale;
  const canvas = new OffscreenCanvas(big, big), context = canvas.getContext('2d');
  context.drawImage(image, 0, 0, big, big);
  const from = context.getImageData(0, 0, big, big).data, to = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let alpha = 0; const sum = [0, 0, 0];
    for (let j = 0; j < scale; j++) for (let i = 0; i < scale; i++) {
      const at = ((y * scale + j) * big + x * scale + i) * 4, a = from[at + 3];
      alpha += a;
      for (let c = 0; c < 3; c++) sum[c] += from[at + c] * a;
    }
    const at = (y * size + x) * 4;
    for (let c = 0; c < 3; c++) to[at + c] = alpha ? Math.round(sum[c] / alpha) : 0;
    to[at + 3] = Math.round(alpha / scale / scale);
  }
  let text = '';
  for (let i = 0; i < to.length; i += 32768) text += String.fromCharCode(...to.subarray(i, i + 32768));
  return btoa(text);
}"""


def read(name):
    return (LOGO / f"{name}.svg").read_text(encoding="utf8")


def split(svg):
    """The part up to the background, and the lock with its lines."""
    at = svg.index("<g", svg.index("</defs>"))
    return svg[:at], svg[at:].removesuffix("</svg>\n").removesuffix("</svg>")


def lock_only():
    """At 16 px the lines blur into a smudge, so that size shows the lock alone."""
    head, mark = split(read("icon"))
    lock = "".join(re.findall(r'<path fill="url\(#wh\)".*?/>', mark))
    return f'{head}<g transform="translate(350 350) scale(1.45) translate(-412.5 -328.5)">{lock}</g></svg>'


def maskable():
    """The lock stays in the middle circle, 80% wide, that no launcher shape cuts."""
    head, mark = split(read("icon-square"))
    return f'{head}<g transform="translate(350 350) scale(.84) translate(-352.5 -351)">{mark}</g></svg>'


def round_launcher():
    """What an adaptive icon shows in a round launcher: the middle 72 of 108 dp."""
    background, foreground = (
        re.sub(r'id="(\w+)"', rf'id="{p}\1"', read(f"android-{name}")).replace("url(#", f"url(#{p}")
        .replace('viewBox="0 0 700 700"', 'viewBox="116.667 116.667 466.667 466.667" width="700" height="700"')
        for p, name in (("b", "background"), ("f", "foreground")))
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 700"><clipPath id="round">'
            f'<circle cx="350" cy="350" r="350"/></clipPath><g clip-path="url(#round)">{background}{foreground}</g></svg>')


def png(size, rgba):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = b"".join(b"\0" + rgba[y * size * 4:(y + 1) * size * 4] for y in range(size))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def ico(layers):
    """Uncompressed layers: the installer and older parts of Windows cannot read PNG ones."""
    entries, images, offset = b"", b"", 6 + 16 * len(layers)
    for size, rgba in layers:
        pixels, mask = bytearray(), bytearray()
        for y in reversed(range(size)):
            row = rgba[y * size * 4:(y + 1) * size * 4]
            for x in range(size):
                pixels += bytes((row[x * 4 + 2], row[x * 4 + 1], row[x * 4], row[x * 4 + 3]))
            bits = "".join("1" if row[x * 4 + 3] == 0 else "0" for x in range(size)).ljust((size + 31) // 32 * 32, "0")
            mask += int(bits, 2).to_bytes(len(bits) // 8, "big")
        image = struct.pack("<IiiHHIIiiII", 40, size, size * 2, 1, 32, 0, len(pixels) + len(mask), 0, 0, 0, 0) + pixels + mask
        entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(image), offset)
        images, offset = images + image, offset + len(image)
    return struct.pack("<HHH", 0, 1, len(layers)) + entries + images


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page()

        def render(svg, size):
            source = "data:image/svg+xml;base64," + base64.b64encode(svg.encode()).decode()
            return base64.b64decode(page.evaluate(RENDER, [source, size]))

        def save(path, svg, size):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(png(size, render(svg, size)))

        icon, small = read("icon"), lock_only()
        save(WEB / "icon-16.png", small, 16)
        for size in (32, 48, 128, 192, 512):
            save(WEB / f"icon-{size}.png", icon, size)
        for size in (192, 512):
            save(WEB / f"icon-maskable-{size}.png", maskable(), size)
        save(WEB / "apple-touch-icon.png", read("icon-square"), 180)

        for density, scale in DENSITIES.items():
            folder = RES / f"mipmap-{density}"
            save(folder / "ic_launcher.png", icon, int(48 * scale))
            save(folder / "ic_launcher_round.png", round_launcher(), int(48 * scale))
            for layer in ("foreground", "background", "monochrome"):
                save(folder / f"ic_launcher_{layer}.png", read(f"android-{layer}"), int(108 * scale))
            save(RES / f"drawable-{density}/splash_logo.png", icon, int(72 * scale))

        for size in (32, 128, 256):
            save(WINDOWS / f"{size}x{size}.png", icon, size)
        save(WINDOWS / "icon.png", icon, 512)
        layers = [(size, render(small if size == 16 else icon, size)) for size in (16, 24, 32, 48, 64, 128, 256)]
        (WINDOWS / "icon.ico").write_bytes(ico(layers))
        browser.close()


if __name__ == "__main__":
    main()
