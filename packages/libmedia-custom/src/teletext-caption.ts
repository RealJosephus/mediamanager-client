import { teletextWasmBase64 } from '../../broadcast-subtitles/teletext-wasm.ts';
import { BroadcastTimeline } from './broadcast-subtitle.ts';

const width = 480, height = 250;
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
    proc_exit: () => { throw Error('Teletext decoder stopped'); },
  } }).exports as Decoder;
  decoder._initialize();
  return decoder;
}

function readRuns(decoder: Decoder, visible: boolean) {
  const pointer = decoder.draw_page(Number(visible));
  const size = decoder.run_length();
  if (size < 2 || size % 2 || size > width * height * 2) throw Error('Invalid Teletext display');
  return new Uint32Array(decoder.memory.buffer, pointer, size).slice();
}

function equal(a?: Uint32Array, b?: Uint32Array) {
  return a === b || a && b && a.length === b.length && a.every((value, i) => value === b[i]);
}

export class TeletextTimeline extends BroadcastTimeline<Page> {
  private decoder: Decoder;
  private pointer: number;

  constructor(header?: Uint8Array, language?: string) {
    super();
    if (header?.length !== 2 || ![2, 5].includes(header[0]! >>> 3)) throw Error('Missing Teletext selector');
    const page = (((header[0]! & 7) || 8) << 8) | header[1]!;
    this.decoder = createDecoder();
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
    const result = this.decoder.finish_page();
    if (!result) return;
    const on = readRuns(this.decoder, true);
    const previous = this.previous(time);
    if (on.length === 2 && !on[1]) {
      if (previous) this.replace(time);
      return;
    }
    const off = result === 2 ? readRuns(this.decoder, false) : undefined;
    if (previous && equal(on, previous.on) && equal(off, previous.off)) return;
    this.replace(time, { on, off });
  }

  protected cost(page: Page) { return page.on.byteLength + (page.off?.byteLength ?? 0); }
  protected plane() { return [width, height] as const; }
  protected flashing(page: Page) { return !!page.off; }
  protected async paint(canvas: OffscreenCanvas, page: Page, phase: number) {
    const context = canvas.getContext('2d');
    if (!context) throw Error('Missing Teletext canvas');
    const runs = phase && page.off ? page.off : page.on;
    const image = context.createImageData(width, height);
    const pixels = new Uint32Array(image.data.buffer);
    let offset = 0;
    for (let i = 0; i < runs.length; i += 2) {
      const count = runs[i]!;
      if (!count || offset + count > pixels.length) throw Error('Invalid Teletext run');
      pixels.fill(runs[i + 1]!, offset, offset + count);
      offset += count;
    }
    if (offset !== pixels.length) throw Error('Truncated Teletext display');
    context.putImageData(image, 0, 0);
  }
}
