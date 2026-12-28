import type { DocumentSubtitle } from './document-text.ts';

export interface TimedTextLayout {
  width: number;
  height: number;
  left: number;
  top: number;
  timescale: number;
}

class Input {
  view: DataView;
  index = 0;
  constructor(bytes: Uint8Array) { this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
  remaining() { return this.view.byteLength - this.index; }
  u8() { return this.view.getUint8(this.index++); }
  i8() { return this.view.getInt8(this.index++); }
  u16() { const n = this.view.getUint16(this.index); this.index += 2; return n; }
  i16() { const n = this.view.getInt16(this.index); this.index += 2; return n; }
  u32() { const n = this.view.getUint32(this.index); this.index += 4; return n; }
  rgba() { return '#' + this.u32().toString(16).padStart(8, '0'); }
  take(size: number) {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.remaining()) throw Error('Invalid timed text atom');
    const data = new Uint8Array(this.view.buffer, this.view.byteOffset + this.index, size);
    this.index += size;
    return data;
  }
  text(size: number) {
    const data = this.take(size);
    const encoding = data[0] === 254 && data[1] === 255 ? 'utf-16be' : data[0] === 255 && data[1] === 254 ? 'utf-16le' : 'utf-8';
    return new TextDecoder(encoding, { fatal: true }).decode(data);
  }
  range() { return { from: this.u16(), to: this.u16() }; }
  region() { return { top: this.i16(), left: this.i16(), bottom: this.i16(), right: this.i16() }; }
  style() { return { ...this.range(), font: this.u16(), face: this.u8(), size: this.u8(), color: this.rgba() }; }
  boxes(read: (type: string, value: Input) => void) {
    for (let count = 0; this.remaining(); count++) {
      if (count > 4096) throw Error('Excessive timed text modifiers');
      const length = this.u32(), type = String.fromCharCode(...this.take(4));
      const size = length === 0 ? this.remaining() : length === 1 ? this.u32() * 4294967296 + this.u32() - 16 : length - 8;
      read(type, new Input(this.take(size)));
    }
  }
}

export function timedTextHeader(bytes: Uint8Array) {
  const data = new Input(bytes);
  const flags = data.u32(), horizontal = data.i8(), vertical = data.i8(), background = data.rgba();
  const box = data.region(), style = data.style(), fonts = new Map<number, string>();
  data.boxes((name, input) => {
    if (name !== 'ftab') return;
    const count = input.u16();
    for (let i = 0; i < count; i++) {
      const id = input.u16(), family = input.text(input.u8()).replace(/\0+$/, '');
      if (family && /^[\p{L}\p{M}\d "'.,_-]+$/u.test(family)) fonts.set(id, family);
    }
  });
  return { flags, horizontal, vertical, background, box, style, fonts };
}

type Description = ReturnType<typeof timedTextHeader>;
type Range = { from: number; to: number };
type Highlight = Range & { start: number; end: number };

export function timedTextSample(bytes: Uint8Array, description: Description, timescale: number, duration: number) {
  const data = new Input(bytes);
  const text = data.text(data.u16());
  if (!Number.isFinite(timescale) || timescale <= 0) throw Error('Invalid timed text clock');
  const styles: Description['style'][] = [], highlights: Range[] = [], blink: Range[] = [], karaoke: Highlight[] = [];
  let box = description.box, wrap = false, color: string | undefined, delay = 0;
  const times = new Set([0]);
  const clock = (ticks: number) => 1000 * ticks / timescale;
  data.boxes((name, input) => {
    switch (name) {
      case 'styl': {
        const count = input.u16();
        if (styles.length + count > 32768) throw Error('Excessive timed text styles');
        for (let i = 0; i < count; i++) styles.push(input.style());
        break;
      }
      case 'hlit': highlights.push(input.range()); break;
      case 'hclr': color = input.rgba(); break;
      case 'tbox': box = input.region(); break;
      case 'twrp': wrap = input.u8() === 1; break;
      case 'dlay': delay = clock(input.u32()); break;
      case 'blnk': blink.push(input.range()); break;
      case 'krok': {
        let start = clock(input.u32());
        const count = input.u16();
        if (karaoke.length || count > 16384) throw Error('Invalid timed text karaoke');
        for (let i = 0; i < count; i++) {
          const end = clock(input.u32()), range = input.range();
          if (end < start || duration && end > duration + 1) throw Error('Invalid karaoke interval');
          if (description.flags & 0x800) range.from = 0;
          karaoke.push({ start, end, ...range });
          times.add(start);
          times.add(end);
          start = end;
        }
        break;
      }
      // A subtitle is never a navigation authority. In particular href
      // payloads cannot cause a request, prompt, or interactive link.
    }
  });
  const points = [...text];
  const boundaries = new Set([0, points.length]);
  for (const range of [...styles, ...blink, ...highlights, ...karaoke]) {
    if (range.from > range.to || range.to > points.length) throw Error('Invalid timed text range');
    boundaries.add(range.from);
    boundaries.add(range.to);
  }
  // Resolve static modifiers by sweeping their sorted ranges once. Avoid a
  // scan of the complete style table for every character or karaoke event.
  function ordered<T extends Range>(values: T[]) {
    values.sort((a, b) => a.from - b.from);
    let at = 0;
    for (const value of values) {
      if (value.from < at) throw Error('Overlapping timed text modifiers');
      at = value.to;
    }
    let i = 0;
    return (pos: number) => {
      while (i < values.length && pos >= values[i]!.to) i++;
      const current = values[i];
      return current && pos >= current.from ? current : undefined;
    };
  }
  const styleAt = ordered(styles), blinkAt = ordered(blink), highlightAt = ordered(highlights);
  const edges = [...boundaries].sort((a, b) => a - b);
  const runs = edges.slice(0, -1).map((from, i) => ({
    from, text: points.slice(from, edges[i + 1]).join(''), style: styleAt(from) ?? description.style,
    blink: !!blinkAt(from), highlight: !!highlightAt(from),
  }));
  return { runs, times: [...times].sort((a, b) => a - b), karaoke, box, color, wrap, delay };
}

export function scrollProgress(flags: number, position: number, duration: number, hold: number) {
  const enter = !!(flags & 32), exit = !!(flags & 64);
  if (!enter && !exit || !duration || duration <= hold) return 0;
  const moving = (duration - hold) / (enter && exit ? 2 : 1);
  if (enter && position < moving) return Math.max(-1, position / moving - 1);
  return exit ? Math.max(0, Math.min(1, (position - duration + moving) / moving)) : 0;
}

const invert = (value: string) => '#' + (0xffffff ^ parseInt(value.slice(1, 7), 16)).toString(16).padStart(6, '0') + 'ff';
const justify = (value: number) => value === 1 ? 'center' : value < 0 ? 'flex-end' : 'flex-start';

export function openTx3g(data: Uint8Array, description: Description, layout: TimedTextLayout, duration: number): DocumentSubtitle {
  const sample = timedTextSample(data, description, layout.timescale, duration);
  const { flags, horizontal, vertical, background, fonts } = description;
  const direction = (flags >> 7) & 3;
  const verticalText = !!(flags & 0x20000);
  let move: ((position: number) => boolean) | undefined;
  return {
    times: sample.times,
    animate: position => move?.(position) ?? false,
    render(index, root, width, height, _continuous, natural) {
      move = undefined;
      if (!sample.runs.length) return;
      const sx = width / natural.width, sy = height / natural.height;
      const region = root.ownerDocument.createElement('div'), window = root.ownerDocument.createElement('div');
      const lines = root.ownerDocument.createElement('div');
      const regionWidth = (layout.width || natural.width) * sx, regionHeight = (layout.height || natural.height) * sy;
      const { left, top, right, bottom } = sample.box;
      const positioned = right > left && bottom > top;
      // FFmpeg normally writes a zero-sized default text box with an opaque
      // background. Use the picture for alignment, but paint only the text.
      const boxColor = flags & 0x40000 ? 'transparent' : background;
      Object.assign(region.style, {
        position: 'absolute', overflow: 'hidden', left: layout.left * sx + 'px', top: layout.top * sy + 'px',
        width: regionWidth + 'px', height: regionHeight + 'px', backgroundColor: flags & 0x40000 ? background : 'transparent',
      });
      Object.assign(window.style, {
        position: 'absolute', display: 'flex', overflow: 'hidden', backgroundColor: positioned ? boxColor : 'transparent',
        left: (positioned ? left * sx : 0) + 'px', top: (positioned ? top * sy : 0) + 'px',
        width: (positioned ? (right - left) * sx : regionWidth) + 'px',
        height: (positioned ? (bottom - top) * sy : regionHeight) + 'px',
        justifyContent: justify(horizontal), alignItems: justify(vertical),
      });
      const align = verticalText ? vertical : horizontal;
      Object.assign(lines.style, {
        backgroundColor: positioned ? 'transparent' : boxColor,
        flex: 'none', whiteSpace: sample.wrap ? 'pre-wrap' : 'pre',
        textAlign: align < 0 ? 'end' : align === 1 ? 'center' : 'start',
        writingMode: verticalText ? 'vertical-rl' : 'horizontal-tb', textOrientation: 'upright',
        lineHeight: 'normal', maxInlineSize: sample.wrap ? '100%' : 'none', overflowWrap: sample.wrap ? 'anywhere' : 'normal',
      });
      const event = sample.times[index]!;
      const current = sample.karaoke.find(entry => entry.start <= event && entry.end > event);
      const blinking: HTMLElement[] = [];
      for (const run of sample.runs) {
        const part = lines.ownerDocument.createElement('span');
        const { face, color, size, font } = run.style;
        const singing = !!current && run.from >= current.from && run.from < current.to;
        const highlight = sample.color;
        const inverse = !highlight && (run.highlight || singing);
        Object.assign(part.style, {
          fontFamily: fonts.get(font) ?? 'sans-serif',
          fontSize: (size || description.style.size || natural.height / 15) * sy + 'px',
          fontWeight: face & 1 ? 'bold' : 'normal', fontStyle: face & 2 ? 'italic' : 'normal',
          textDecoration: face & 4 ? 'underline' : 'none',
          color: inverse ? invert(color) : singing ? highlight : color,
          backgroundColor: inverse ? invert(background) : run.highlight ? highlight : 'transparent',
        });
        if (run.blink) blinking.push(part);
        part.textContent = run.text;
        lines.append(part);
      }
      window.append(lines);
      region.append(window);
      root.append(region);
      if (blinking.length || flags & 0x60) {
        let phase = -1, progress = NaN;
        const outer = window.getBoundingClientRect(), inner = lines.getBoundingClientRect();
        const horizontalScroll = direction === 1 || direction === 3;
        const sign = direction < 2 ? -1 : 1;
        const before = horizontalScroll ? outer.right - inner.left : outer.bottom - inner.top;
        const after = horizontalScroll ? inner.right - outer.left : inner.bottom - outer.top;
        move = position => {
          const scroll = scrollProgress(flags, position, duration, sample.delay);
          const flash = Math.floor(position / 500) % 2;
          let changed = false;
          if (progress !== scroll) {
            progress = scroll;
            const pixels = (scroll * sign > 0 ? before : after) * scroll * sign;
            lines.style.translate = horizontalScroll ? pixels + 'px 0' : '0 ' + pixels + 'px';
            changed = true;
          }
          if (blinking.length && phase !== flash) {
            phase = flash;
            for (const part of blinking) part.style.visibility = flash ? 'hidden' : 'visible';
            changed = true;
          }
          return changed;
        };
      }
    },
  };
}
