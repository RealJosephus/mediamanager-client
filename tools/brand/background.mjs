import { outline } from './geometry.mjs';
import { black, defs, frame, gradient, group, ink, lines, lockup, mono, n, offset, paint, path, rect } from './mark.mjs';

const round = value => Number(value.toFixed(3));
const opposite = (w, h, content) => group(`transform="translate(${w} ${h}) rotate(180)"`, content);

function textured(plate, id, w, h, pixels = w) {
  const tile = w === h;
  const count = tile ? Math.round(Math.min(25, Math.max(7, pixels / 34)))
    : Math.round(Math.min(60, Math.max(14, Math.min(w, h * 2.7) / 36)));
  const profile = tile
    ? [[0, 0], [0.54, 0], [0.594, 0.103], [0.692, 0.661], [0.799, 1], [0.89, 0.81], [1, 0.155]]
    : [[0, 0], [0.4, 0], [0.436, 0.29], [0.512, 0.91], [0.593, 1], [0.738, 0.81], [0.908, 0.5], [1, 0.075]];
  const rx = (tile ? 0.588 : 0.726) * w;
  const ry = (tile ? 0.632 : 0.586) * h;
  const transform = ` gradientTransform="translate(${w / 2} ${h / 2}) rotate(0) scale(${rx} ${ry})"`;
  const glow = gradient(id + '-ink', [0, 0, 1], profile.map(([t, opacity]) => [t, tile ? 26 : 29, opacity]), transform);
  const clip = plate.replace(` fill="${black}"`, '');
  const mask = `<clipPath id="${id}-inside" clipPathUnits="userSpaceOnUse">${clip}</clipPath>`;

  // Fade both ends of each fan of cubic curves. The clear center keeps
  // the wordmark readable on every aspect ratio.
  const strokes = [];
  for (let j = 0; j < count; j++) {
    const t = (j + 0.45) / count;
    const anchor = 0.505 - 0.265 * t;
    const curve = tile
      ? [-0.055, -0.12 + 0.62 * t, 0.29 - 0.24 * t, 0.23 + 0.01 * t, -0.03 * t, 0.84 + 0.07 * t, 0.73 - 0.42 * t, 1.05]
      : [-0.028 * 0.789, -0.30 + 0.724 * t, (0.367 - 0.483 * t) * 0.789 + 0.14, -0.015,
        (anchor - 0.28) * 0.789 + 0.07, 0.904, anchor * 0.789 + 0.16, 1.03];
    const coords = curve.map((v, i) => round(v * (i % 2 ? h : w)));
    const d = 'M' + coords.slice(0, 2).join(' ') + 'C' + coords.slice(2).join(' ');
    const width = tile ? w / 1024 * (2.06 + 1.93 * t) * Math.max(1, Math.min(3.4, 345 / pixels))
      : w / 1920 * (1.13 + 1.63 * t) * Math.max(1, Math.min(3.5, 1240 / w));
    const opacity = Math.pow(Math.sin(Math.PI * t), tile ? 1.52 : 1.75);
    strokes.push(`<path d="${d}" stroke-width="${round(width)}" stroke-opacity="${round(opacity)}"/>`);
  }
  const attrs = `id="${id}-lines" clip-path="url(#${id}-inside)" stroke="url(#${id}-ink)" fill="none"`;
  return lines(plate + '<!--background-lines-->', defs(mask, glow),
    group(attrs, strokes, opposite(w, h, strokes)), '<!--end-background-lines-->');
}

function square(inset) {
  const end = 1024 - inset;
  const radius = (1024 - 2 * inset) * 0.223;
  return outline([[inset, inset], [end, inset], [end, end], [inset, end]].map(point => [...point, radius, 1.58]));
}

export function tile({ size = 1024, rounded = true, profile = 'display', fill = 0.73, pixels = 1024, flat = false } = {}) {
  const inset = profile === 'display' ? 11 : profile === 'small' ? 14 : 0;
  const edge = (gap, color) => rounded ? path(square(gap), color) : rect(gap, gap, 1024 - 2 * gap, 1024 - 2 * gap, color);
  const plate = edge(inset, black);
  const rim = rounded && profile === 'display' && lines(
    defs(gradient('appedge', [180, 4, 698, 996], [[0, 120, 0.38], [0.28, 86, 0.16], [0.73, 20, 0.03], [1, 82, 0.24]])),
    path(square(3), 'none', ' stroke-width="4" stroke="url(#appedge)"'));
  const x = profile === 'micro' ? 498 : profile === 'small' ? 501 : 505;
  return offset(0, 0, size / 1024, inset && edge(0, frame),
    pixels >= 128 && !flat ? textured(plate, 'folio', 1024, 1024, pixels) : plate, rim,
    mono(x, 510, 1024 * fill, ink, profile));
}

export const backdrop = (w, h) => textured(rect(0, 0, w, h, black), 'sweep', w, h);

function wing(w, h, id) {
  // x, y, shear Y, shear X, corner radius, highlight, midtone, base
  const panels = [
    [480, 490, -0.425, -0.473, 130, 145, 45, 20],
    [387, 292, -0.365, -0.417, 121, 186, 72, 25],
    [265, 74, -0.31, -0.364, 123, 212, 101, 36],
    [132, -157, -0.213, -0.30, 108, 235, 129, 42],
    [1, -382, -0.165, -0.23, 107, 251, 142, 48],
  ];
  const silhouettes = [];
  const art = panels.map(([x, y, a, b, r, shine, mid, base], i) => {
    const tag = id + i;
    const lighting = defs(
      gradient(tag + 'tone', [-90, -48, -174, 640], [[0, mid], [0.093, mid], [0.31, base], [0.59, 17], [0.93, 10], [1, 10]]),
      gradient(tag + 'arc', [-0.87 * r, -0.19 * r, 3.8 * r],
        [[0, shine, 0.94], [0.112, shine, 0.51], [0.32, mid, 0.39], [0.58, base, 0.17], [1, 10, 0]]),
      gradient(tag + 'rim', [-265, -90, 15, 212],
        [[0, base, 0.25], [0.265, shine, 0.55], [0.61, shine, 0.98], [0.79, mid, 0.54], [1, base, 0.25]]),
      gradient(tag + 'fade', [0, -28, -325, 425], [[0, 10, 0], [0.28, 10, 0.12], [0.78, 10, 0.41], [1, 10, 0.85]]),
    );
    const d = `M-1250 0 H-${n(r * 1.36)} C-${n(0.715 * r)} 0 -${n(0.4 * r)} 0 -${n(0.196 * r)} ${n(r * 0.196)}`
      + ` C0 ${n(0.4 * r)} 0 ${n(0.715 * r)} 0 ${n(r * 1.36)} V1850 H-1250Z`;
    const transform = `transform="translate(${x} ${y}) matrix(1 ${a} ${b} 1 0 0)"`;
    silhouettes.push(`<path ${transform} d="${d}"/>`);
    return lines(lighting, group(transform, paint(d, tag + 'tone'), paint(d, tag + 'arc'),
      paint(d, tag + 'fade', ` stroke="url(#${tag}rim)" stroke-width="1.8"`)));
  });
  const shade = gradient(id + 'soften', [12, 188, 462, 432], [[0, 10, 0.015], [0.34, 10, 0.16], [0.73, 10, 0.51], [1, 10, 0.84]]);
  // Share the panel geometry with the clip. An unbounded light overlay
  // leaves a vertical seam where it crosses the dark background.
  const clip = defs(`<clipPath id="${id}-panels" clipPathUnits="userSpaceOnUse">`, silhouettes, '</clipPath>');
  return group(`transform="scale(${n(w / 1920)} ${n(h / 720)})"`, defs(shade), art, clip,
    rect(0, 0, 785, 720, `url(#${id}soften)`, ` clip-path="url(#${id}-panels)"`));
}

export function sides(w, h, id = 'tv') {
  return lines(wing(w, h, id + 'L'), opposite(w, h, wing(w, h, id + 'R')));
}

export function shelf(width) {
  return lines(backdrop(width, 720), sides(width, 720, 'shelf'),
    lockup(width / 2, 720 * 0.492, Math.min(width * 0.49, 720 * 1.405)));
}
