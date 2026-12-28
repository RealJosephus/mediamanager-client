import {
  backspace, clearLine, clearWindow, defineWindow, length, lines, locate, newLine, putGlyph, showWindow,
  type CaptionWindow,
} from './cea708-window.ts';

type Receiver = { current: number; windows: Map<number, CaptionWindow> };
export interface Cea708Display { windows: CaptionWindow[]; time: number }
type Publish = (time: number, picture?: Cea708Display) => void;

function fresh(): Receiver { return { current: -1, windows: new Map() }; }
function copy(window: CaptionWindow): CaptionWindow { return { ...window, cells: window.cells.slice() }; }
function active(window: CaptionWindow, time: number) {
  return window.visible || !!window.motion && window.motion.end > time;
}

// U+200B and U+FEFF occupy one transparent cell here. The second may not
// break a word. Neither is sent to the browser's text shaping engine.
const g2: Record<number, string> = {
  0x20: '\u200b', 0x21: '\ufeff', 0x25: '\u2026', 0x2a: '\u0160', 0x2c: '\u0152', 0x30: '\u2588',
  0x31: '\u2018', 0x32: '\u2019', 0x33: '\u201c', 0x34: '\u201d', 0x35: '\u2022', 0x39: '\u2122',
  0x3a: '\u0161', 0x3c: '\u0153', 0x3d: '\u2120', 0x3f: '\u0178', 0x76: '\u215b', 0x77: '\u215c',
  0x78: '\u215d', 0x79: '\u215e', 0x7a: '\u2502', 0x7b: '\u2510', 0x7c: '\u2514',
  0x7d: '\u2500', 0x7e: '\u2518', 0x7f: '\u250c',
};

// Count whole syntactic elements, including the reserved C0/C2/C3
// extensions. A mask, color or future extension can contain 8e or 8f
// without interrupting an active delay.
function commandLength(bytes: Uint8Array, offset: number) {
  const code = bytes[offset]!;
  if (code === 0x10) {
    const ext = bytes[offset + 1];
    if (ext === undefined) return 2;
    if (ext < 32) return 2 + (ext >> 3);
    if (ext < 128 || ext >= 160) return 2;
    if (ext < 144) return ext < 136 ? 6 : 7;
    return 3 + ((bytes[offset + 2] ?? 0) & 63);
  }
  if (code < 32) return code >= 24 ? 3 : code >= 16 ? 2 : 1;
  if (code < 136 || code >= 160) return 1;
  if (code <= 141) return 2;
  if (code === 0x90 || code === 0x92) return 3;
  if (code === 0x91) return 4;
  if (code === 0x97) return 5;
  return code >= 0x98 ? 7 : 1;
}

function apply(receiver: Receiver, data: Uint8Array, time: number, wide: boolean, korean: boolean) {
  const op = data[0]!, a = data[1]!, b = data[2]!, c = data[3]!, d = data[4]!;
  const windows = receiver.windows;
  if (op >= 0x80 && op < 0x88) {
    receiver.current = windows.has(op & 7) ? op & 7 : -1;
    return false;
  }
  if (op >= 0x88 && op <= 0x8c) {
    let repaint = false;
    for (const [id, window] of windows) {
      if (!(a & (1 << id))) continue;
      repaint ||= active(window, time);
      if (op === 0x88) clearWindow(window);
      else if (op === 0x8c) {
        windows.delete(id);
        if (receiver.current === id) receiver.current = -1;
      } else {
        showWindow(window, op === 0x8b ? !window.visible : op === 0x89, time);
        repaint ||= active(window, time);
      }
    }
    return repaint;
  }
  if (op >= 0x98 && op <= 0x9f) {
    receiver.current = op & 7;
    const old = windows.get(receiver.current);
    const window = defineWindow(receiver.current, data, wide, old);
    windows.set(window.id, window);
    return active(window, time) || !!old && active(old, time);
  }
  const window = windows.get(receiver.current);
  if (!window) return false;
  switch (op) {
    case 0x08: backspace(window); break;
    case 0x0c: clearWindow(window); break;
    case 0x0d: newLine(window); break;
    case 0x0e: clearLine(window); break;
    case 0x10: {
      if (a >= 0x20 && a <= 0x7f) putGlyph(window, g2[a] ?? '_');
      else if (a >= 0xa0) putGlyph(window, a === 0xa0 ? '\u33c4' : '_');
      else return false;
      break;
    }
    case 0x18: {
      const code = a * 256 + b;
      const text = a && korean ? new TextDecoder('euc-kr').decode(data.subarray(1, 3))
        : code < 32 || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCharCode(code);
      putGlyph(window, text);
      break;
    }
    case 0x90:
      window.pen = { ...window.pen, textTag: a >> 4, offset: a >> 2 & 3, size: a & 3,
        italic: !!(b & 128), underline: !!(b & 64), edge: b >> 3 & 7, font: b & 7 };
      return false;
    case 0x91:
      window.pen = { ...window.pen, foreground: a, background: b, edgeColor: c & 63 };
      return false;
    case 0x92:
      locate(window, a & 15, b & 63);
      return false;
    case 0x97:
      window.style = {
        fill: a, border: (b >> 6) | ((c & 128) >> 5), borderColor: b & 63, wrap: !!(c & 64),
        print: c >> 4 & 3, scroll: c >> 2 & 3, justify: c & 3, duration: (d >> 4) * 500, direction: d >> 2 & 3, effect: d & 3,
      };
      window.line = Math.min(window.line, lines(window) - 1);
      window.offset = Math.min(window.offset, length(window));
      break;
    default:
      if (op < 32 || op >= 128 && op < 160) return false;
      putGlyph(window, op === 127 ? '\u266a' : String.fromCharCode(op));
  }
  return active(window, time);
}

/** Each service owns its pen, eight windows and a delayed command buffer.
 * Project timed commands onto the timeline immediately, but retain the
 * pre-delay receiver until the deadline. DLC can then pull them forward
 * without undoing a roll-up or drawing an extra character. */
export class Cea708Service {
  private state = fresh();
  private partial = new Uint8Array();
  private deferred: Uint8Array[] = [];
  private size = 0;
  private until: number | undefined;
  private wide: boolean;
  private korean: boolean;
  constructor(wide: boolean, language?: string) {
    this.wide = wide;
    this.korean = /^(?:ko|kor)(?:-|$)/i.test(language ?? '');
  }

  private display(receiver: Receiver, time: number, publish: Publish) {
    const windows = [...receiver.windows.values()].filter(window => active(window, time))
      .sort((a, b) => b.priority - a.priority || b.id - a.id).map(copy);
    publish(time, windows.length ? { windows, time } : undefined);
  }

  private advance(now: number) {
    while (this.until !== undefined && this.until <= now) {
      const time = this.until;
      this.until = undefined;
      while (this.deferred.length) {
        const command = this.deferred.shift()!;
        this.size -= command.length;
        if (command[0] === 0x8d && command[1]) {
          this.until = time + command[1] * 100;
          break;
        }
        apply(this.state, command, time, this.wide, this.korean);
      }
    }
  }

  private forecast(publish: Publish) {
    if (this.until === undefined || !this.deferred.length) return;
    const projected: Receiver = { current: this.state.current, windows: new Map() };
    this.state.windows.forEach((window, id) => projected.windows.set(id, copy(window)));
    let time = this.until, dirty = false;
    for (const command of this.deferred) {
      if (command[0] === 0x8d && command[1]) {
        if (dirty) this.display(projected, time, publish);
        dirty = false;
        time += command[1] * 100;
      } else dirty = apply(projected, command, time, this.wide, this.korean) || dirty;
    }
    if (dirty) this.display(projected, time, publish);
  }

  receive(input: Uint8Array, time: number, publish: Publish) {
    this.advance(time);
    if (input.length === 1 && input[0] === 0x8f) this.partial = new Uint8Array();
    const data = this.partial.length ? Uint8Array.from([...this.partial, ...input]) : input;
    this.partial = new Uint8Array();
    let dirty = false;
    for (let cursor = 0; cursor < data.length;) {
      const end = cursor + commandLength(data, cursor);
      if (end > data.length) {
        this.partial = data.slice(cursor);
        break;
      }
      const command = data.subarray(cursor, end);
      cursor = end;
      const op = command[0]!;
      if (op === 0x8f) {
        this.until = undefined;
        this.size = 0;
        this.deferred.length = 0;
        this.state = fresh();
        dirty = true;
        continue;
      }
      if (this.until !== undefined && (op === 0x8e || this.size + command.length >= 128)) {
        this.until = time;
        this.advance(time);
        dirty = true;
      }
      if (op === 0x8e) continue;
      if (this.until !== undefined) {
        this.deferred.push(command.slice());
        this.size += command.length;
      } else if (op === 0x8d) {
        if (command[1]) this.until = time + command[1] * 100;
      } else dirty = apply(this.state, command, time, this.wide, this.korean) || dirty;
    }
    if (dirty) this.display(this.state, time, publish);
    this.forecast(publish);
  }
}
