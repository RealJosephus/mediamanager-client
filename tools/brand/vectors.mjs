import { black, defs, gradient, group, ink, lines, lockup, mono, offset, rect, tvWordmark } from './mark.mjs';
import { backdrop, shelf, sides, tile } from './background.mjs';

export const launcherSizes = [16, 20, 24, 32, 40, 48, 64, 128, 256, 512, 1024];

export function vectors() {
  const files = new Map();
  const title = '<title>MediaManager</title>';
  function save(name, body, w = 1024, h = w, width = w, height = h) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${w} ${h}">`;
    files.set(name + '.svg', lines(svg, title, body, '</svg>') + '\n');
  }

  const paper = defs(gradient('paper', [0, 0, 500, 700], [[0, 250], [0.47, 232], [1, 201]]));
  save('Preview', lines(group('transform="translate(720 0)"', title, shelf(1920)), paper,
    rect(0, 0, 720, 720, 'url(#paper)'), offset(150, 150, 1, tile({ size: 420 }))), 2640, 720);
  save('MediaManager', tile({ rounded: false }));
  save('Icon', tile());
  save('Symbol', mono(512, 512, 1000, ink));
  save('Mono/Symbol', mono(512, 512, 1000, black));
  save('Mono/Symbol-Reverse', mono(512, 512, 1000, ink));
  save('Mono/App-icon', tile({ flat: true }));
  for (const [mode, color] of [['Light', black], ['Dark', ink]]) {
    save('Header-' + mode, lockup(90, 15.72, 176, color, true), 180, 32);
    save('Lockup-' + mode, lockup(720, 128, 1416, color), 1440, 260);
  }

  function icon(name, pixels, options) {
    save(name, tile({ ...options, pixels }), 1024, 1024, pixels, pixels);
  }
  for (const name of ['Favicon', 'Web/favicon']) icon(name, 32, { profile: 'micro', fill: 0.85 });
  icon('Web/favicon-16', 16, { profile: 'micro', fill: 0.856 });
  icon('Web/favicon-32', 32, { profile: 'small', fill: 0.776 });
  icon('Web/apple-touch-icon', 180, { rounded: false });
  icon('Web/app-icon', 1024);
  for (const size of [192, 512]) {
    icon('Web/app-icon-' + size, size);
    icon(`Web/app-icon-${size}-maskable`, size, { rounded: false, fill: 0.678 });
  }
  save('Desktop/macOS', offset(100, 100, 1, tile({ size: 824 })));
  for (const size of launcherSizes) {
    const profile = size <= 24 ? 'micro' : size <= 48 ? 'small' : 'display';
    const fill = size <= 16 ? 0.856 : size <= 24 ? 0.804 : size <= 48 ? 0.776 : 0.73;
    icon('Desktop/launcher-' + size, size, { profile, fill });
  }

  save('Mobile/iOS-AppIcon', tile({ rounded: false }));
  save('Mobile/android-background', backdrop(108, 108), 108);
  const adaptive = mono(53.6, 53.8, 56.2, ink, 'small');
  save('Mobile/android-foreground', adaptive, 108);
  save('Mobile/android-monochrome', adaptive, 108);

  for (const [w, h] of [[1280, 768], [400, 240], [800, 480]]) {
    save(`TV/back-${w}x${h}`, backdrop(w, h), w, h);
    save(`TV/middle-${w}x${h}`, sides(w, h), w, h);
    save(`TV/front-${w}x${h}`, mono(w * 0.496, h * 0.495, h * 0.686, ink), w, h);
  }
  save('TV/AndroidTV-Banner', lines(backdrop(320, 180), sides(320, 180),
    mono(159, 69, 96, ink), tvWordmark.draw(64, 148, 192 / tvWordmark.width)), 320, 180);
  for (const width of [1920, 2320]) {
    const art = shelf(width);
    save(width === 1920 ? 'Top-Shelf' : 'Top-Shelf-Wide', art, width, 720);
    save(`TV/Top-Shelf-${width * 2}x1440`, art, width, 720, width * 2, 1440);
  }
  return files;
}
