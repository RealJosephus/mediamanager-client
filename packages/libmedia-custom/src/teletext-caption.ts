import { teletextWasmBase64 } from '../../broadcast-subtitles/teletext-wasm.ts';
import { BroadcastTimeline } from './broadcast-subtitle.ts';

interface Page {
  on: Uint32Array;
  off?: Uint32Array;
}
interface Decoder extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  open_page(number: number, region: number): number;
  put_line(): void;
  finish_page(): number;
  draw_page(visible: number): number;
  run_length(): number;
  open_channel(number: number): number;
  put_pair(first: number, second: number, milliseconds: number): void;
  finish_channel(): number;
}

// The three national option bits in a header select within this group.
// X/28 and M/29 character set designations take priority in the decoder.
function group(language?: string) {
  switch (language?.toLowerCase()) {
    case 'pol': return 8;
    case 'tur': return 16;
    case 'hrv': case 'slv': case 'ron': case 'rum': return 24;
    case 'rus': case 'ukr': case 'bul': case 'srp': case 'est': case 'lav': case 'lit': return 32;
    case 'ell': case 'gre': return 48;
    case 'ara': return 64;
    case 'heb': return 80;
    default: return 0;
  }
}

let compiled: WebAssembly.Module | undefined;
function createDecoder() {
  compiled ??= new WebAssembly.Module(Uint8Array.from(atob(teletextWasmBase64), c => c.charCodeAt(0)));
  // No ambient capabilities. libc diagnostics receive EBADF.
  const closed = () => 8;
  const decoder = new WebAssembly.Instance(compiled, { wasi_snapshot_preview1: {
    fd_close: closed, fd_seek: closed, fd_write: closed,
    proc_exit: () => { throw Error('Broadcast decoder stopped'); },
  } }).exports as Decoder;
  decoder._initialize();
  return decoder;
}

function readRuns(decoder: Decoder, visible: boolean, area: number) {
  const pointer = decoder.draw_page(Number(visible));
  const size = decoder.run_length();
  if (size < 2 || size % 2 || size > area * 2) throw Error('Invalid broadcast display');
  return new Uint32Array(decoder.memory.buffer, pointer, size).slice();
}

function equal(a?: Uint32Array, b?: Uint32Array) {
  return a === b || a && b && a.length === b.length && a.every((value, i) => value === b[i]);
}

abstract class VbiTimeline extends BroadcastTimeline<Page> {
  protected decoder = createDecoder();
  protected abstract width: number;
  protected abstract height: number;
  protected x = 0;
  protected y = 0;

  protected receivePage(result: number, time: number) {
    if (!result) return;
    const on = readRuns(this.decoder, true, this.width * this.height);
    const previous = this.previous(time);
    if (on.length === 2 && !on[1]) {
      if (previous) this.replace(time);
      return;
    }
    const off = result === 2 ? readRuns(this.decoder, false, this.width * this.height) : undefined;
    if (previous && equal(on, previous.on) && equal(off, previous.off)) return;
    this.replace(time, { on, off });
  }

  protected cost(page: Page) { return page.on.byteLength + (page.off?.byteLength ?? 0); }
  protected plane() { return [this.width + this.x * 2, this.height + this.y * 2] as const; }
  protected flashing(page: Page) { return !!page.off; }
  protected async paint(canvas: OffscreenCanvas, page: Page, phase: number) {
    const context = canvas.getContext('2d');
    if (!context) throw Error('Missing broadcast canvas');
    const runs = phase && page.off ? page.off : page.on;
    const image = context.createImageData(this.width, this.height);
    const pixels = new Uint32Array(image.data.buffer);
    let offset = 0;
    for (let i = 0; i < runs.length; i += 2) {
      const count = runs[i]!;
      if (!count || offset + count > pixels.length) throw Error('Invalid broadcast run');
      pixels.fill(runs[i + 1]!, offset, offset + count);
      offset += count;
    }
    if (offset !== pixels.length) throw Error('Truncated broadcast display');
    context.putImageData(image, this.x, this.y);
  }
}

export class TeletextTimeline extends VbiTimeline {
  protected width = 480;
  protected height = 250;
  private pointer: number;

  constructor(header?: Uint8Array, language?: string) {
    super();
    if (header?.length !== 2 || ![2, 5].includes(header[0]! >>> 3)) throw Error('Missing Teletext selector');
    const page = (((header[0]! & 7) || 8) << 8) | header[1]!;
    this.pointer = this.decoder.open_page(page, group(language));
    if (!this.pointer) throw Error('Invalid Teletext page');
  }

  protected decode(data: Uint8Array, time: number) {
    const id = data[0];
    if (id === undefined || !((id >= 0x10 && id <= 0x1f) || (id >= 0x99 && id <= 0x9b))) return;
    for (let cursor = 1; cursor + 2 <= data.length;) {
      const type = data[cursor++]!, length = data[cursor++]!;
      if (cursor + length > data.length) break;
      // Preserve regular lines too. Enhancements, downloaded fonts and
      // magazine defaults can be carried outside subtitle data units.
      if ((type === 2 || type === 3) && length === 44 && data[cursor + 1] === 0xe4) {
        new Uint8Array(this.decoder.memory.buffer, this.pointer, 42).set(data.subarray(cursor + 2, cursor + length));
        this.decoder.put_line();
      }
      cursor += length;
    }
    this.receivePage(this.decoder.finish_page(), time);
  }
}

/** Line 21 uses 15 rows of 32 characters in the title-safe region.
 * libzvbi supplies a one-cell margin on each side for the text box. */
export class Cea608Timeline extends VbiTimeline {
  protected width = 34 * 16;
  protected height = 15 * 26;
  protected override x = 48;
  protected override y = 49;

  constructor(header?: Uint8Array) {
    super();
    if (header?.length !== 2 || !this.decoder.open_channel(header[0]!)) throw Error('Invalid CEA-608 channel');
  }

  protected decode(data: Uint8Array, time: number) {
    if (data.length % 2) throw Error('Incomplete line-21 pair');
    for (let i = 0; i < data.length; i += 2) this.decoder.put_pair(data[i]!, data[i + 1]!, time);
    this.receivePage(this.decoder.finish_channel(), time);
  }
}
