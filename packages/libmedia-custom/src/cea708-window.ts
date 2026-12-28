/** CTA-708 service state. Coordinates here are cells in the transmitted
 * window. The canvas renderer alone converts them to physical pixels. */
export interface CaptionPen {
  size: number; offset: number; textTag: number; font: number; edge: number; underline: boolean; italic: boolean;
  foreground: number; background: number; edgeColor: number;
}
export interface WindowStyle {
  fill: number; border: number; borderColor: number;
  wrap: boolean; print: number; scroll: number; justify: number;
  effect: number; direction: number; duration: number;
}
export interface Glyph {
  character: string;
  pen: CaptionPen;
}
export interface CaptionWindow {
  id: number; priority: number; visible: boolean;
  x: number; y: number; relative: boolean; anchor: number;
  rows: number; columns: number; rowLock: boolean; columnLock: boolean;
  pen: CaptionPen; style: WindowStyle;
  penStyle: number; windowStyle: number;
  line: number; offset: number;
  cells: (Glyph | undefined)[];
  motion?: { start: number; from: number; end: number };
}

export function windowStyle(id: number): WindowStyle {
  return {
    justify: id === 6 ? 2 : 0, print: id === 7 ? 2 : 0, scroll: id === 7 ? 1 : 3,
    fill: id === 2 || id === 5 ? 192 : 0, wrap: id >= 4 && id <= 6,
    border: 0, borderColor: 0, effect: 0, direction: 0, duration: 0,
  };
}

export function penStyle(id: number): CaptionPen {
  return {
    font: id >= 6 ? id - 3 : id - 1, size: 1, offset: 1, textTag: 0, italic: false, underline: false,
    foreground: 63, background: id >= 6 ? 192 : 0, edgeColor: 0, edge: id >= 6 ? 3 : 0,
  };
}

export function defineWindow(id: number, bytes: Uint8Array, wide: boolean, old?: CaptionWindow): CaptionWindow {
  const options = bytes[1]!, anchor = bytes[4]! >> 4;
  const rows = Math.min(15, (bytes[4]! & 15) + 1);
  const columns = Math.min(wide ? 42 : 32, (bytes[5]! & 63) + 1);
  const cells: CaptionWindow['cells'] = Array(columns * rows);
  const ws = (bytes[6]! >> 3 & 7) || old?.windowStyle || 1, ps = (bytes[6]! & 7) || old?.penStyle || 1;
  const style = old?.windowStyle === ws ? old.style : windowStyle(ws);
  const pen = old?.penStyle === ps ? old.pen : penStyle(ps);
  const window: CaptionWindow = {
    id, priority: options & 7, visible: !!(options & 32), rowLock: !!(options & 16), columnLock: !!(options & 8),
    relative: !!(bytes[2]! & 128), x: bytes[3]!, y: bytes[2]! & 127, anchor: anchor <= 8 ? anchor : 0,
    rows, columns, style, pen, windowStyle: ws, penStyle: ps, cells, line: 0, offset: 0,
  };
  if (old) {
    for (let y = 0; y < Math.min(rows, old.rows); y++) {
      for (let x = 0; x < Math.min(columns, old.columns); x++) {
        cells[y * columns + x] = old.cells[y * old.columns + x];
      }
    }
    window.line = Math.min(lines(window) - 1, old.line);
    window.offset = Math.min(length(window), old.offset);
    if (old.visible === window.visible) window.motion = old.motion;
  }
  return window;
}

export function visibleFraction(window: CaptionWindow, time: number) {
  const { motion, visible } = window;
  if (!motion || time >= motion.end) return visible ? 1 : 0;
  if (time <= motion.start) return motion.from;
  return motion.from + (Number(visible) - motion.from) * (time - motion.start) / (motion.end - motion.start);
}

export function showWindow(window: CaptionWindow, visible: boolean, time: number) {
  if (window.visible === visible) return;
  const { effect, duration } = window.style;
  const from = visibleFraction(window, time);
  window.visible = visible;
  window.motion = undefined;
  if ((effect === 1 || effect === 2) && duration) {
    const end = time + Math.round(Math.abs(Number(visible) - from) * duration);
    if (end > time) window.motion = { start: time, end, from };
  }
}

export function clearWindow(window: CaptionWindow) {
  window.cells.fill(undefined);
  window.line = window.offset = 0;
}

export const vertical = (window: CaptionWindow) => window.style.print >= 2;
export const lines = (window: CaptionWindow) => vertical(window) ? window.columns : window.rows;
export const length = (window: CaptionWindow) => vertical(window) ? window.rows : window.columns;

function reverseLines(window: CaptionWindow) { return window.style.scroll === (vertical(window) ? 0 : 2); }

// Normalize both axes into reading order. Scrolling moves toward line zero,
// whether the receiver prints to the left, right, top or bottom.
export function cell(window: CaptionWindow, line: number, column: number) {
  if (reverseLines(window)) line = lines(window) - 1 - line;
  if (window.style.print & 1) column = length(window) - 1 - column;
  return vertical(window) ? column * window.columns + line : line * window.columns + column;
}

export function locate(window: CaptionWindow, row: number, column: number) {
  let line = Math.min(lines(window) - 1, vertical(window) ? column : row);
  let offset = Math.min(length(window) - 1, vertical(window) ? row : column);
  if (reverseLines(window)) line = lines(window) - 1 - line;
  if (window.style.print & 1) offset = length(window) - 1 - offset;
  window.line = line;
  window.offset = window.style.justify ? 0 : offset;
}

export function clearLine(window: CaptionWindow) {
  for (let i = 0; i < length(window); i++) window.cells[cell(window, window.line, i)] = undefined;
  window.offset = 0;
}

export function backspace(window: CaptionWindow) {
  if (window.offset > 0) window.cells[cell(window, window.line, --window.offset)] = undefined;
}

export function newLine(window: CaptionWindow) {
  window.offset = 0;
  if (window.line + 1 < lines(window)) {
    window.line++;
    return;
  }
  for (let i = 0; i < lines(window) - 1; i++) {
    for (let j = 0; j < length(window); j++) {
      window.cells[cell(window, i, j)] = window.cells[cell(window, i + 1, j)];
    }
  }
  clearLine(window);
}

function wrap(window: CaptionWindow, next: string) {
  const carry: Glyph[] = [];
  if (next !== ' ') {
    for (let j = window.offset - 1; j >= 0; j--) {
      const glyph = window.cells[cell(window, window.line, j)];
      if (!glyph || glyph.character === ' ' || glyph.character === '\u200b') break;
      carry.unshift(glyph);
    }
    if (carry.length === length(window)) carry.length = 0;
    for (let j = 0; j < carry.length; j++) backspace(window);
    if (window.offset && window.cells[cell(window, window.line, window.offset - 1)]?.character === ' ') backspace(window);
  }
  newLine(window);
  for (const glyph of carry) window.cells[cell(window, window.line, window.offset++)] = glyph;
}

export function putGlyph(window: CaptionWindow, character: string) {
  if (window.offset >= length(window)) {
    if (!window.style.wrap) return;
    wrap(window, character);
    if (character === ' ') return;
  }
  window.cells[cell(window, window.line, window.offset++)] = { character, pen: window.pen };
}
