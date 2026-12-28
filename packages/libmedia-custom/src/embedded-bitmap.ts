import { xsubTiming } from './xsub.ts';
import { maxVobSubBytes } from './vobsub-index.ts';

export interface BitmapPacket {
  time: number;
  duration: number;
  data: Uint8Array<ArrayBuffer>;
}

export interface BitmapUpdate {
  generation: number;
  format: 'pgs' | 'vobsub' | 'dvb' | 'xsub' | 'arib' | 'teletext' | 'cea608' | 'cea708';
  language?: string;
  header?: Uint8Array<ArrayBuffer>;
  packets: BitmapPacket[];
  /** More queued packets are needed to reconstruct this seek position. */
  preroll?: boolean;
  ended: boolean;
  invalid: boolean;
}

export type ReadBitmaps = (generation: number) => BitmapUpdate | null;

function join(parts: readonly Uint8Array[]) {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}

function unsigned(n: number) {
  const bytes = [n & 255];
  while (n >= 256) { n = Math.floor(n / 256); bytes.unshift(n & 255); }
  return Uint8Array.from(bytes);
}

function element(id: number, ...parts: Uint8Array[]) {
  const length = parts.reduce((size, part) => size + part.length, 0);
  let marker = 128;
  while (length >= marker - 1) marker *= 128;
  return join([unsigned(id), unsigned(marker + length), ...parts]);
}

const encode = (text: string) => new TextEncoder().encode(text);
const ebml = element(0x1a45dfa3, element(0x4286, unsigned(1)), element(0x42f7, unsigned(1)),
  element(0x42f2, unsigned(4)), element(0x42f3, unsigned(8)), element(0x4282, encode('matroska')),
  element(0x4287, unsigned(4)), element(0x4285, unsigned(2)));
const info = element(0x1549a966, element(0x2ad7b1, unsigned(1000000)),
  element(0x4d80, encode('MediaManager')), element(0x5741, encode('MediaManager')));

/** Rewrap one decoded container block, including its original DVD palette,
 * without recreating a subtitle stream or scanning the movie for other cues. */
export function vobSubPacket(header: Uint8Array, packet: BitmapPacket) {
  const track = element(0xae, element(0xd7, unsigned(1)), element(0x73c5, unsigned(1)), element(0x83, unsigned(17)),
    element(0x9c, unsigned(0)), element(0x86, encode('S_VOBSUB')), element(0x63a2, header));
  const block = element(0xa1, Uint8Array.of(0x81, 0, 0, 0), packet.data);
  const group = packet.duration ? element(0xa0, block, element(0x9b, unsigned(packet.duration))) : element(0xa0, block);
  const cluster = element(0x1f43b675, element(0xe7, unsigned(0)), group);
  return join([ebml, element(0x18538067, info, element(0x1654ae6b, track), cluster)]);
}

interface Display extends BitmapPacket {
  epoch: boolean;
  clear: boolean;
}

/** libbitsub accepts one DVB PES data field per DV record. Rebase 90 kHz
 * timestamps at acquisition points so late seeks cannot overflow the field. */
export function dvbDisplay(display: BitmapPacket, origin: number) {
  const ticks = Math.round((display.time - origin) * 90);
  if (ticks < 0 || ticks > 0xffffffff) throw Error('Invalid DVB display time');
  const bytes = new Uint8Array(10 + display.data.length);
  bytes.set([0x44, 0x56]);
  const view = new DataView(bytes.buffer);
  view.setUint32(2, ticks);
  view.setUint32(6, display.data.length);
  bytes.set(display.data, 10);
  return bytes;
}

/** Decode only the selected track. PGS segments may be delivered together
 * or as separate packets. A seek can also land mid-epoch, before a complete
 * presentation is available. */
export class BitmapTimeline {
  readonly displays: Display[] = [];
  private current?: { time: number; duration: number; epoch: boolean; clear: boolean; segments: Uint8Array[] };
  private pending?: BitmapPacket;
  private bytes = 0;
  private partialBytes = 0;
  private changedAt = Infinity;
  readonly format: BitmapUpdate['format'];
  readonly header: Uint8Array;
  constructor(update: BitmapUpdate) {
    if (update.format === 'arib' || update.format === 'teletext' || update.format === 'cea608' || update.format === 'cea708') throw Error('Broadcast subtitle decoder required');
    this.format = update.format;
    this.header = update.header ?? new Uint8Array();
  }
  push(update: BitmapUpdate, position: number) {
    this.append(update, position);
    // Keep the palette and object history, but do not expose an intermediate
    // composition to the renderer while the demuxer drains the seek backlog.
    return update.preroll && !update.ended ? new Float64Array() : this.starts();
  }
  starts() {
    return Float64Array.from(this.displays, cue => cue.time);
  }
  /** All displays strictly before this clock keep the same index, palette
   * and pixels. A SUP snapshot can span many independent input chunks. */
  takeUnchangedBefore() {
    const time = this.changedAt;
    this.changedAt = Infinity;
    return time;
  }
  /** Publish one snapshot per visible update, even for streams split over many segments. */
  append(update: BitmapUpdate, position: number) {
    if (update.invalid || update.format !== this.format) throw Error('Invalid bitmap packet');
    this.prune(position);
    for (const packet of update.packets) {
      if (!Number.isSafeInteger(packet.time) || !Number.isSafeInteger(packet.duration) || packet.duration < 0 ||
        !packet.data.length || packet.data.length > 4 * 1024 * 1024) throw Error('Invalid bitmap packet');
      if (this.format === 'vobsub') this.add({ ...packet, epoch: true, clear: false });
      else if (this.format === 'xsub') this.add({ ...packet, ...xsubTiming(packet.data), epoch: true, clear: false });
      else if (this.format === 'dvb') this.dvb(packet);
      else this.segments(packet);
    }
    if (update.ended) {
      if (this.pending) throw Error('Incomplete bitmap segment');
      this.finish();
    }
  }
  private add(display: Display) {
    if (this.bytes + display.data.length > maxVobSubBytes || this.displays.length >= 65536) {
      throw Error('Bitmap subtitle buffer exceeded');
    }
    this.bytes += display.data.length;
    this.changedAt = Math.min(this.changedAt, display.time);
    let at = this.displays.length;
    while (at && this.displays[at - 1]!.time > display.time) at--;
    this.displays.splice(at, 0, display);
  }
  private prune(position: number) {
    // Keep the state needed for palette/object reuse and delayed cues.
    let first = 0;
    for (let i = 1; i < this.displays.length && this.displays[i]!.time <= position - 60000; i++) {
      if (this.displays[i]!.epoch) first = i;
    }
    if (first) {
      this.changedAt = -Infinity;
      for (const display of this.displays.splice(0, first)) this.bytes -= display.data.length;
    }
  }
  private finish() {
    const current = this.current;
    if (!current) return;
    const { segments, ...display } = current;
    if (this.format === 'pgs' && segments.at(-1)?.[0] !== 0x80) segments.push(Uint8Array.of(0x80, 0, 0));
    this.add({ ...display, data: join(segments) });
    this.current = undefined;
    this.partialBytes = 0;
  }
  private dvb(packet: BitmapPacket) {
    // DVBSub in Matroska has composition and ancillary page ids in CodecPrivate.
    // In a TS they may be absent, in which case retain the whole selected PES.
    const page = this.header.length >= 4 ? this.header[0]! * 256 + this.header[1]! : -1;
    const ancillary = this.header.length >= 4 ? this.header[2]! * 256 + this.header[3]! : -1;
    const partial = this.pending;
    const data = partial ? join([partial.data, packet.data]) : packet.data;
    this.pending = undefined;
    for (let at = data[0] === 0x20 ? 2 : 0; at < data.length;) {
      if (data[at] === 0xff) break;
      if (data[at] !== 0x0f) throw Error('Invalid DVB sync byte');
      const source = at === 0 && partial ? partial : packet;
      const type = data[at + 1], id = data[at + 2]! * 256 + data[at + 3]!;
      const size = data[at + 4]! * 256 + data[at + 5]!, end = at + 6 + size;
      if (!Number.isInteger(end) || end > data.length) {
        this.pending = { ...source, data: data.slice(at) };
        break;
      }
      if (page < 0 || id === page || id === ancillary) {
        if (this.current && this.current.time !== source.time) this.finish();
        const display: NonNullable<typeof this.current> = this.current ??= {
          time: source.time, duration: source.duration, segments: [], epoch: false, clear: false,
        };
        if (type === 0x10 && (page < 0 || id === page)) {
          if (size < 2 || (size - 2) % 6) throw Error('Invalid DVB page composition');
          const timeout = data[at + 6]! * 1000, state = data[at + 7]! >> 2 & 3;
          display.epoch = state === 1 || state === 2;
          display.clear = size === 2;
          if (timeout) display.duration = Math.min(display.duration || Infinity, timeout);
        }
        this.partialBytes += size + 6;
        if (this.partialBytes > 16 * 1024 * 1024 || display.segments.length >= 8192) throw Error('DVB display too large');
        display.segments.push(data.subarray(at, end));
        if (type === 0x80 && (page < 0 || id === page)) this.finish();
      }
      at = end;
    }
  }
  private segments(packet: BitmapPacket) {
    const partial = this.pending;
    const data = partial ? join([partial.data, packet.data]) : packet.data;
    this.pending = undefined;
    for (let at = 0; at < data.length;) {
      const source = at === 0 && partial ? partial : packet;
      const type = data[at]!;
      const size = data[at + 1]! * 256 + data[at + 2]!;
      const end = at + 3 + size;
      if (!Number.isInteger(end) || end > data.length) {
        this.pending = { ...source, data: data.slice(at) };
        break;
      }
      if (type === 0x16) {
        if (size < 11) throw Error('Invalid PGS composition');
        this.finish();
        // A PGS acquisition point (0x40) carries a complete display just
        // like an epoch start (0x80). Match the demuxer's seek boundaries.
        this.current = { time: source.time, duration: source.duration, segments: [],
          epoch: !!(data[at + 10]! & 0xc0), clear: data[at + 13] === 0 && data[at + 11] === 0 };
      }
      if (this.current) {
        this.partialBytes += size + 3;
        if (this.partialBytes > 16 * 1024 * 1024 || this.current.segments.length >= 8192) throw Error('PGS display too large');
        this.current.segments.push(data.subarray(at, end));
        if (type === 0x80) this.finish();
      }
      at = end;
    }
  }
}
