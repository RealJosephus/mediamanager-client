import type { BitmapUpdate } from './embedded-bitmap.ts';

interface Display<Screen> { time: number; screen?: Screen; height?: number; cost: number }
interface BroadcastFrame {
  bounds: true; imageData: ImageData; offsetX: number; offsetY: number; screenWidth: number; screenHeight: number;
}

export interface BroadcastTrack {
  readonly unchangedBefore: number;
  push(update: BitmapUpdate, position: number): Float64Array<ArrayBuffer>;
  time(index: number): number | undefined;
  display(index: number, phase: number, time?: number): Promise<{
    frame?: BroadcastFrame; end: number; phase?: number; reserveHeight?: number; animatedUntil?: number; anchored?: boolean;
  }>;
}

/** Keep immutable commands, not a decoded plane per subtitle. A new picture
 * cancels any future timer belonging to the previous picture. */
export abstract class BroadcastTimeline<Screen> implements BroadcastTrack {
  private displays: Display<Screen>[] = [];
  private bytes = 0;
  unchangedBefore = Infinity;
  protected abstract cost(screen: Screen): number;
  private surface?: OffscreenCanvas;
  protected abstract decode(data: Uint8Array, time: number): void;
  protected abstract plane(screen: Screen): readonly [number, number];
  protected abstract flashing(screen: Screen): boolean;
  protected abstract paint(canvas: OffscreenCanvas, screen: Screen, phase: number, time: number): Promise<void>;
  protected animatedUntil(_screen: Screen): number | undefined { return; }
  protected anchored(_screen: Screen): boolean { return false; }

  protected replace(time: number, screen?: Screen) {
    if (!Number.isSafeInteger(time)) throw Error('Invalid broadcast subtitle timestamp');
    this.unchangedBefore = Math.min(this.unchangedBefore, time);
    while (this.displays.length && this.displays.at(-1)!.time >= time) this.bytes -= this.displays.pop()!.cost;
    const cost = screen ? this.cost(screen) : 0;
    this.bytes += cost;
    if (this.bytes > 32 * 1024 * 1024 || this.displays.length >= 4096) throw Error('Too many queued broadcast displays');
    if (screen || this.displays.length) this.displays.push({ time, screen, cost });
  }

  protected previous(time: number): Screen | undefined {
    return this.displays.findLast(display => display.time <= time)?.screen;
  }

  time(index: number) { return this.displays[index]?.time; }

  push(update: BitmapUpdate, position: number) {
    this.unchangedBefore = Infinity;
    if (update.invalid) throw Error('Invalid broadcast subtitle packet');
    for (const packet of update.packets) {
      this.decode(packet.data, packet.time);
      // Retain the active picture and its predecessor for gap placement.
      // Keep short backwards clock corrections inside the same generation.
      if (this.displays.length > 2 && this.displays[2]!.time < position - 5000) {
        this.unchangedBefore = -Infinity;
        const keep = this.displays.findLastIndex(display => display.time < position - 5000);
        for (const display of this.displays.splice(0, keep - 1)) this.bytes -= display.cost;
      }
    }
    return update.preroll && !update.ended ? new Float64Array() : Float64Array.from(this.displays, item => item.time);
  }

  private async rasterize(screen: Screen, phase: number, time: number) {
    const [width, height] = this.plane(screen);
    if (!(width > 0 && height > 0 && width <= 1920 && height <= 1080)) throw Error('Invalid broadcast subtitle plane');
    const canvas = this.surface ??= new OffscreenCanvas(width, height);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw Error('Missing subtitle canvas');
    context.clearRect(0, 0, width, height);
    context.save();
    try { await this.paint(canvas, screen, phase, time); }
    finally { context.restore(); }
    const { data } = context.getImageData(0, 0, width, height);
    let left = width, top = height, right = -1, bottom = -1;
    for (let y = 0, cursor = 3; y < height; y++) {
      for (let x = 0; x < width; x++, cursor += 4) {
        if (!data[cursor]) continue;
        left = Math.min(left, x); top = Math.min(top, y);
        right = Math.max(right, x); bottom = y;
      }
    }
    if (right < left) return;
    return {
      bounds: true as const, screenWidth: width, screenHeight: height, offsetX: left, offsetY: top,
      imageData: context.getImageData(left, top, right - left + 1, bottom - top + 1),
    };
  }

  async display(index: number, phase: number, time?: number) {
    const cue = this.displays[index];
    const end = this.time(index + 1) ?? Infinity;
    if (!cue?.screen) return { end };
    const frame = await this.rasterize(cue.screen, phase, time ?? cue.time);
    const flashing = this.flashing(cue.screen);
    let reserveHeight = cue.height = Math.max(cue.height ?? 0, frame?.imageData.height ?? 0);
    if (frame && reserveHeight < frame.screenHeight / 3) {
      for (let i = index + 1; i <= index + 4; i++) {
        const next = this.displays[i], prior = this.displays[i - 1]!;
        if (!next || next.time - cue.time > 3000 || !prior.screen && next.time - prior.time > 350) break;
        if (!next.screen || this.plane(next.screen)[1] !== frame.screenHeight) continue;
        try {
          next.height ??= (await this.rasterize(next.screen, 0, next.time))?.imageData.height ?? 0;
          if (next.height < frame.screenHeight / 3) reserveHeight = Math.max(reserveHeight, next.height);
        } catch { break; }
      }
    }
    return { end, frame, reserveHeight, phase: flashing ? phase : undefined,
      animatedUntil: this.animatedUntil(cue.screen), anchored: this.anchored(cue.screen) };
  }
}
