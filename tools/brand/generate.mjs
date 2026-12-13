import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { PNG } from 'pngjs';
import { icns, ico } from './desktop.mjs';
import { launcherSizes, vectors } from './vectors.mjs';

const root = resolve(import.meta.dirname, '../..');
const art = vectors();
function write(file, data) {
  const target = resolve(root, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data);
}

function png(name, { width, opaque = false } = {}) {
  const svg = new Resvg(art.get(name + '.svg'), {
    font: { loadSystemFonts: false },
    fitTo: width ? { mode: 'width', value: width } : { mode: 'original' },
  });
  const image = svg.render();
  if (!opaque) return image.asPng();
  // Apple icon catalogs require RGB files without an alpha channel.
  return PNG.sync.write({ data: image.pixels, width: image.width, height: image.height }, { colorType: 2 });
}

for (const [name, svg] of art) write('assets/brand/' + name, svg);
const inter = dirname(createRequire(import.meta.url).resolve('@fontsource-variable/inter/package.json'));
write('assets/brand/Inter-OFL.txt', readFileSync(resolve(inter, 'LICENSE')));

const web = 'apps/web/public/';
for (const name of ['app-icon', 'favicon']) write(web + name + '.svg', art.get('Web/' + name + '.svg'));
write(web + 'brand.svg', art.get('Header-Dark.svg'));
write(web + 'symbol.svg', art.get('Symbol.svg'));
write(web + 'app-icon-180.png', png('Web/apple-touch-icon', { opaque: true }));
for (const size of [192, 512]) {
  const name = 'app-icon-' + size;
  write(web + name + '.png', png('Web/' + name));
  write(web + name + '-maskable.png', png('Web/' + name + '-maskable', { opaque: true }));
}

const desktop = 'apps/tauri/desktop/icons/';
const windows = new Map();
for (const size of launcherSizes) {
  const image = png('Desktop/launcher-' + size);
  if (size <= 256) windows.set(size, image);
  if ([16, 24, 32, 48, 64, 128, 256, 512].includes(size)) write(desktop + `${size}x${size}.png`, image);
}
write(desktop + 'app.ico', ico(windows));
write(desktop + 'app.icns', icns(width => png('Desktop/macOS', { width })));

write('apps/tauri/mobile/ios/AppIcon.appiconset/AppIcon.png', png('Mobile/iOS-AppIcon', { opaque: true }));
const tv = 'apps/tv/assets/';
for (const file of art.keys()) {
  if (!file.startsWith('TV/')) continue;
  const name = file.slice(3, -4);
  write(tv + name + '.png', png('TV/' + name, { opaque: !/^(front|middle)-/.test(name) }));
}
for (const name of ['Top-Shelf', 'Top-Shelf-Wide']) write(tv + name + '.png', png(name, { opaque: true }));
