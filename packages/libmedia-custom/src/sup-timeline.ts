import { BitmapTimeline, type BitmapUpdate } from './embedded-bitmap.ts';
import { maxVobSubBytes } from './vobsub-index.ts';

const pgs: BitmapUpdate = { generation: 0, format: 'pgs', packets: [], ended: false, invalid: false };

/** Strip the SUP transport envelope and hand complete HDMV segments to the
 * same display-set assembler used by embedded tracks. Keep the whole sidecar
 * available for backward seeks, including the original palette epochs. */
export class SupTimeline {
  readonly timeline = new BitmapTimeline(pgs);
  private readonly header = new Uint8Array(13);
  private readonly view = new DataView(this.header.buffer);
  private target = this.header;
  private used = 0;
  private received = 0;
  private ticks?: number;
  private composing = false;
  private finished = false;

  feed(chunk: Uint8Array): void {
    if (this.finished) throw Error('Cannot append to a finished SUP stream');
    if (chunk.byteLength > maxVobSubBytes - this.received) throw Error('The bitmap subtitle input exceeds 256 MiB.');
    this.received += chunk.byteLength;
    for (let offset = 0; offset < chunk.length;) {
      // Fill the fixed header or the exact payload allocation. Never join
      // the accumulated prefix again when a reader sends tiny chunks.
      const count = Math.min(this.target.length - this.used, chunk.length - offset);
      this.target.set(chunk.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used < this.target.length) return;
      if (this.target === this.header) {
        this.beginSegment();
        if (this.used < this.target.length) continue;
      }
      // END has a zero-length payload and can complete at the very last
      // byte of a read. Only a clear PCS or a replacement ends a held cue.
      const packet = { time: Math.round(this.ticks! / 90), duration: 0, data: this.target };
      this.timeline.append({ ...pgs, packets: [packet] }, Number.NEGATIVE_INFINITY);
      this.target = this.header;
      this.used = 0;
    }
  }

  private beginSegment(): void {
    if (this.view.getUint16(0) !== 0x5047) throw Error('Invalid SUP segment signature');
    const type = this.header[10], size = this.view.getUint16(11);
    if (type === 0x16) {
      if (size < 11) throw Error('Invalid SUP composition');
      // PCS PTS controls the display. DTS and object preparation times may
      // fall on the other side of a wrap. Round only the unwrapped clock.
      const raw = this.view.getUint32(2);
      this.ticks = this.ticks === undefined ? raw : this.ticks + ((raw - this.ticks) | 0);
      this.composing = true;
    } else if (!this.composing) throw Error('Missing SUP composition');
    else if (type === 0x80) {
      if (size) throw Error('Invalid SUP end segment');
      this.composing = false;
    } else if (type !== 0x14 && type !== 0x15 && type !== 0x17) throw Error('Invalid SUP segment type');
    this.target = new Uint8Array(3 + size);
    this.target.set(this.header.subarray(10));
    this.used = 3;
  }

  finish(): void {
    if (this.finished) return;
    if (this.used) throw Error('Incomplete SUP segment');
    this.timeline.append({ ...pgs, ended: true }, Number.NEGATIVE_INFINITY);
    if (!this.timeline.displays.length) throw Error('The bitmap subtitle file contains no cues.');
    this.finished = true;
  }
}
