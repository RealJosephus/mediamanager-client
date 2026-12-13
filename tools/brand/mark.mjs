import { createRequire } from 'node:module';
import { openSync } from 'fontkit';
import { colors } from '../../packages/design-tokens/src/index.ts';
import { contours } from './geometry.mjs';

export const n = value => Number(value.toFixed(5));
export const gray = level => '#' + level.toString(16).padStart(2, '0').toUpperCase().repeat(3);
export const black = colors.dark.canvas;
export const { ink, frame } = colors.brand;
export const lines = (...items) => items.flat().filter(Boolean).join('\n');
export const defs = (...content) => lines('<defs>', ...content, '</defs>');
export const group = (attributes, ...content) => lines(`<g ${attributes}>`, ...content, '</g>');
export const offset = (x, y, scale, ...content) =>
  group(`transform="translate(${n(x)} ${n(y)}) scale(${n(scale)})"`, ...content);
export const rect = (x, y, w, h, fill, extra = '') =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"${extra}/>`;
export const path = (d, fill, extra = '') => `<path fill="${fill}" d="${d}"${extra}/>`;
export const paint = (d, id, extra) => path(d, `url(#${id})`, extra);

// Stops are [offset, gray level, optional opacity]. Three coordinates
// describe a radial gradient, four describe the endpoints of a linear one.
export function gradient(id, coords, stops, extra = '') {
  const radial = coords.length === 3;
  const type = radial ? 'radialGradient' : 'linearGradient';
  const fields = radial ? ['cx', 'cy', 'r'] : ['x1', 'y1', 'x2', 'y2'];
  const attrs = fields.map((name, i) => `${name}="${n(coords[i])}"`).join(' ');
  return lines(`<${type} id="${id}" gradientUnits="userSpaceOnUse" ${attrs}${extra}>`,
    stops.map(([position, level, alpha = 1]) => {
      const opacity = alpha === 1 ? '' : ` stop-opacity="${n(alpha)}"`;
      return `<stop offset="${n(position)}" stop-color="${gray(level)}"${opacity}/>`;
    }), `</${type}>`);
}

export function mono(x, y, size, color, profile = 'display') {
  return offset(x - size / 2, y - size / 2, size / 1000, path(contours[profile].join(''), color));
}

// Outline the wordmark once, including its optical spacing. No fonts are
// needed on the device or in SVG viewers.
const resolve = createRequire(import.meta.url).resolve;
const font = openSync(resolve('@fontsource-variable/inter/files/inter-latin-standard-normal.woff2'));
function wordmark(wght, opsz) {
  const face = font.getVariation({ wght, opsz });
  const em = face.unitsPerEm;
  const { glyphs, positions } = face.layout('MediaManager');
  const spacing = [0, -31, -14, -21, -8, -2, -41, -27, -29, -30, -24, -27];
  let x = -glyphs[0].bbox.minX;
  let width;
  const paths = glyphs.map((glyph, i) => {
    x += spacing[i];
    const shape = `<path transform="translate(${n(x)} 0)" d="${glyph.path.toSVG()}"/>`;
    width = (x + glyph.bbox.maxX) / em;
    x += positions[i].xAdvance;
    return shape;
  });
  return {
    width, cap: glyphs[0].bbox.maxY / em,
    draw(left, baseline, size, fill = ink) {
      const scale = Number((size / em).toFixed(10));
      return group(`fill="${fill}" transform="translate(${n(left)} ${n(baseline)}) scale(${scale} ${-scale})"`, paths);
    },
  };
}

const regular = wordmark(571, 32);
const compact = wordmark(595, 25);
export const tvWordmark = wordmark(588, 28);

export function lockup(x, y, width, color = ink, header = false) {
  const word = header ? compact : regular;
  const ratio = header ? 1.197 : 1.275;
  const gap = header ? 0.255 : 0.302;
  const size = width / (word.width + ratio + gap);
  const left = x - width / 2;
  const baseline = y + size * (word.cap / 2 - 0.016);
  return lines(mono(left + size * ratio / 2, y, ratio * size, color, header ? 'small' : 'display'),
    word.draw(left + size * (ratio + gap), baseline, size, color));
}
