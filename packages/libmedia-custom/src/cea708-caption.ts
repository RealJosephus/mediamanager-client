import { BroadcastTimeline } from './broadcast-subtitle.ts';
import { Cea708Service, type Cea708Display } from './cea708-service.ts';
import {
  cell, length, lines, vertical, visibleFraction, type CaptionWindow, type Glyph,
} from './cea708-window.ts';

type Canvas = OffscreenCanvasRenderingContext2D;
const faces = [
  'sans-serif', '"Courier New", monospace', 'serif', 'monospace', 'sans-serif', 'fantasy', 'cursive', 'sans-serif',
];
const transparent = (character: string) => character === '\u200b' || character === '\ufeff';

export function captionColor(value: number, phase: number) {
  const opacity = value >> 6;
  if (opacity === 3 || opacity === 1 && phase) return 'transparent';
  const red = (value >> 4 & 3) * 85, green = (value >> 2 & 3) * 85, blue = (value & 3) * 85;
  return 'rgba(' + [red, green, blue, opacity === 2 ? 0.5 : 1].join(',') + ')';
}

export function windowBounds(window: CaptionWindow, wide: boolean) {
  const screen = wide ? 1280 : 960, safeWidth = screen * 0.8, safeHeight = 576;
  const width = Math.round(safeWidth * window.columns / (wide ? 42 : 32));
  const height = Math.round(safeHeight * window.rows / 15);
  const x = window.x / (window.relative ? 99 : wide ? 209 : 159);
  const y = window.y / (window.relative ? 99 : 74);
  const left = screen / 10 + Math.round(safeWidth * x - (window.anchor % 3) * width / 2);
  const top = 72 + Math.round(safeHeight * y - Math.floor(window.anchor / 3) * height / 2);
  return { width, height, left: Math.min(screen - width, Math.max(left, 0)), top: Math.min(720 - height, Math.max(top, 0)) };
}

// Resolve the visual order after line editing. Justification never mutates
// the stored pen position, which is needed for subsequent overwrites.
export function positionLine(window: CaptionWindow, line: number) {
  const count = length(window);
  const items: { at: number; glyph: Glyph; size: number }[] = [];
  for (let i = 0; i < count; i++) {
    const glyph = window.cells[cell(window, line, i)];
    if (glyph) items.push({ at: i, glyph, size: 1 });
  }
  const first = items[0], last = items.at(-1), align = window.style.justify;
  if (!first || !last || !align) return items;
  const used = last.at - first.at + 1, extra = count - used;
  const gaps = items.filter(item => item.glyph.character === ' ' && item !== first && item !== last);
  let move = -first.at + (align === 1 ? extra : align === 2 ? extra / 2 : 0);
  for (const item of items) {
    item.at += move;
    if (align === 3 && gaps.includes(item)) {
      item.size += extra / gaps.length;
      move += extra / gaps.length;
    }
  }
  return items;
}

function border(context: Canvas, window: CaptionWindow, width: number, height: number) {
  const style = window.style, color = captionColor(style.borderColor, 0);
  if (!style.border || style.border > 5) return;
  context.save();
  if (style.border === 4 || style.border === 5) {
    context.fillStyle = color;
    context.fillRect(style.border === 4 ? -4 : 4, 4, width, height);
  } else {
    context.lineWidth = 3;
    context.strokeStyle = color;
    context.strokeRect(-1.5, -1.5, width + 3, height + 3);
    if (style.border !== 3) {
      const light = 'rgba(255,255,255,.55)', dark = 'rgba(0,0,0,.55)';
      context.strokeStyle = style.border === 1 ? light : dark;
      context.beginPath();
      context.moveTo(-1.5, height + 2);
      context.lineTo(-1.5, -1.5);
      context.lineTo(width + 2, -1.5);
      context.stroke();
      context.strokeStyle = style.border === 1 ? dark : light;
      context.beginPath();
      context.moveTo(width + 1.5, -1.5);
      context.lineTo(width + 1.5, height + 1.5);
      context.lineTo(-1.5, height + 1.5);
      context.stroke();
    }
  }
  context.restore();
}

function drawCharacter(ctx: Canvas, glyph: Glyph, phase: number, width: number, height: number) {
  const { pen, character } = glyph;
  if (transparent(character)) {
    ctx.clearRect(0, 0, width, height);
    return;
  }
  ctx.fillStyle = captionColor(pen.background, phase);
  ctx.fillRect(0, 0, width, height);
  const color = captionColor(pen.foreground, phase);
  if (color === 'transparent') return;
  const scale = (pen.size === 0 ? 0.75 : pen.size === 2 ? 1.25 : 1) * (pen.offset === 0 || pen.offset === 2 ? 0.75 : 1);
  const font = Math.round(height * 0.81 * scale);
  ctx.font = (pen.italic ? 'italic ' : '') + (pen.font === 7 ? 'small-caps ' : '')
    + font + 'px ' + faces[pen.font]!;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const x = width / 2, y = height * (pen.offset === 0 ? 0.7 : pen.offset === 2 ? 0.32 : 0.53);
  const draw = (dx: number, dy: number, stroke: boolean) => {
    if (character === '\u33c4') {
      ctx.font = 'bold ' + Math.round(font / 2) + 'px sans-serif';
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(dx + 1, dy + y - height / 4, width - 2, height / 2);
      ctx.fillText('CC', x + dx, y + dy, width - 4);
    } else if (stroke) ctx.strokeText(character, x + dx, y + dy, width);
    else ctx.fillText(character, x + dx, y + dy, width);
  };
  if (pen.edge && pen.edge < 6) {
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2, font / 10);
    ctx.strokeStyle = ctx.fillStyle = captionColor(pen.edgeColor, 0);
    if (pen.edge === 3) draw(0, 0, true);
    else if (pen.edge === 4 || pen.edge === 5) draw(pen.edge === 4 ? -2 : 2, 2, false);
    else {
      const direction = pen.edge === 1 ? 1 : -1;
      draw(direction, direction, false);
      ctx.fillStyle = 'rgba(255,255,255,.7)';
      draw(-direction, -direction, false);
    }
  }
  ctx.fillStyle = color;
  draw(0, 0, false);
  if (pen.underline) ctx.fillRect(0, Math.min(height - 2, y + font * 0.4), width, 2);
}

function paintWindow(context: Canvas, window: CaptionWindow, width: number, height: number, phase: number) {
  border(context, window, width, height);
  context.beginPath();
  context.rect(0, 0, width, height);
  context.clip();
  context.fillStyle = captionColor(window.style.fill, phase);
  context.fillRect(0, 0, width, height);
  const down = vertical(window);
  for (let i = 0; i < lines(window); i++) {
    for (const { glyph, at, size } of positionLine(window, i)) {
      const first = cell(window, i, 0);
      const position = window.style.print & 1 ? length(window) - at - size : at;
      const column = down ? first % window.columns : position;
      const row = down ? position : Math.floor(first / window.columns);
      const x = Math.round(column * width / window.columns), y = Math.round(row * height / window.rows);
      const nextX = Math.round((column + (down ? 1 : size)) * width / window.columns);
      const nextY = Math.round((row + (down ? size : 1)) * height / window.rows);
      context.save();
      context.translate(x, y);
      drawCharacter(context, glyph, phase, nextX - x, nextY - y);
      context.restore();
    }
  }
}

export class Cea708Timeline extends BroadcastTimeline<Cea708Display> {
  private service: Cea708Service;
  private wide: boolean;
  private layer?: OffscreenCanvas;

  constructor(header?: Uint8Array, language?: string) {
    super();
    if (header?.length !== 2 || !header[0] || header[0] > 63 || header[1]! > 1) throw Error('Invalid CEA-708 service');
    this.wide = !!header[1];
    this.service = new Cea708Service(this.wide, language);
  }

  protected decode(data: Uint8Array, time: number) {
    this.service.receive(data, time, (at, screen) => this.replace(at, screen));
  }

  protected plane() { return [this.wide ? 1280 : 960, 720] as const; }
  protected override anchored(screen: Cea708Display) {
    return screen.windows.length > 1 || screen.windows.some(window => vertical(window) || !!window.motion);
  }
  protected override animatedUntil(screen: Cea708Display) {
    const until = Math.max(...screen.windows.map(window => window.motion?.end ?? -Infinity));
    return until > screen.time ? until : undefined;
  }
  protected flashing(screen: Cea708Display) {
    return screen.windows.some(window => window.style.fill >> 6 === 1 || window.cells.some(
      glyph => glyph && (glyph.pen.foreground >> 6 === 1 || glyph.pen.background >> 6 === 1)));
  }
  protected cost(screen: Cea708Display) {
    return screen.windows.reduce((sum, window) => sum + 384 + window.cells.length * 8
      + window.cells.reduce((cost, glyph) => cost + (glyph ? 48 : 0), 0), 0);
  }

  protected async paint(canvas: OffscreenCanvas, screen: Cea708Display, phase: number, time: number) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('Missing CEA-708 canvas');
    const layer = this.layer ??= new OffscreenCanvas(1032, 584);
    const scratch = layer.getContext('2d');
    if (!scratch) throw Error('Missing CEA-708 window');
    for (const window of screen.windows) {
      const progress = visibleFraction(window, time);
      if (progress <= 0) continue;
      const { left, top, width, height } = windowBounds(window, this.wide);
      scratch.clearRect(0, 0, width + 8, height + 8);
      scratch.save();
      scratch.translate(4, 4);
      paintWindow(scratch, window, width, height, phase);
      scratch.restore();
      ctx.save();
      ctx.translate(left - 4, top - 4);
      const w = width + 8, h = height + 8;
      if (progress < 1 && window.style.effect === 2) {
        const direction = window.style.direction;
        ctx.beginPath();
        ctx.rect(direction === 1 ? w * (1 - progress) : 0, direction === 3 ? h * (1 - progress) : 0,
          direction < 2 ? w * progress : w, direction >= 2 ? h * progress : h);
        ctx.clip();
      } else ctx.globalAlpha = progress;
      ctx.drawImage(layer, 0, 0, w, h, 0, 0, w, h);
      ctx.restore();
    }
  }
}
