import {
  ARIBB24BitmapParsedToken, ARIBB24FlashingControlType as Flash, CanvasRendererOption, FeederOption,
  clear, getTokenizeInformation, glyphs, palette, render, renderBackground,
} from 'aribb24.js/broadcast';
import { captionGroup, downloadedGlyphs } from './arib-data.ts';
import { AribLayout, type AribScreen } from './arib-layout.ts';
import { BroadcastTimeline } from './broadcast-subtitle.ts';

type Decoder = NonNullable<ReturnType<typeof getTokenizeInformation>>[1];
const scale: [number, number] = [1, 1];
const style = CanvasRendererOption.from({
  font: { normal: '"Hiragino Maru Gothic Pro", "BIZ UDGothic", "Yu Gothic Medium", "MediaManager B24", sans-serif' },
  replace: { glyph: glyphs },
});
let japanese: Promise<void> | undefined;
async function loadJapanese() {
  const fonts = (globalThis as typeof globalThis & { fonts?: FontFaceSet }).fonts;
  if (!fonts || typeof FontFace !== 'function') return;
  const url = new URL('@fontsource/noto-sans-jp/files/noto-sans-jp-japanese-400-normal.woff2', import.meta.url).href;
  const font = await new FontFace('MediaManager B24', 'url(' + JSON.stringify(url) + ')').load();
  fonts.add(font);
}

async function drawPng(context: OffscreenCanvasRenderingContext2D, token: ARIBB24BitmapParsedToken, phase: number) {
  const data = new DataView(token.binary);
  if (data.byteLength < 33 || data.getUint32(0) !== 0x89504e47 || data.getUint32(4) !== 0x0d0a1a0a
    || data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452 || !data.getUint32(16) || !data.getUint32(20)
    || data.getUint32(16) > 1920 || data.getUint32(20) > 1080 || data.getUint8(25) !== 3) {
    throw Error('Invalid B24 bitmap');
  }
  const { normal_dataurl, flashing_dataurl, width, height } = ARIBB24BitmapParsedToken.toDataURL(token, palette);
  for (const layer of [normal_dataurl, phase ? undefined : flashing_dataurl]) {
    if (!layer) continue;
    const bytes = Uint8Array.from(atob(layer.slice(layer.indexOf(',') + 1)), char => char.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    try {
      if (image.width !== width || image.height !== height) throw Error('Unexpected B24 bitmap size');
      context.drawImage(image, token.x_position, token.y_position);
    } finally { image.close(); }
  }
}

export class AribTimeline extends BroadcastTimeline<AribScreen> {
  private tag: number;
  private profileC: boolean;
  private management?: Uint8Array;
  private layout?: AribLayout;
  private decoder?: Decoder;
  private downloaded = 0;
  private readonly history: { time: number; data: Uint8Array }[] = [];
  private historyBytes = 0;
  private replay = -1;

  constructor(header?: Uint8Array) {
    super();
    if (!header || header.length < 10 || header[0]! > 7 || header[1]! > 1) throw Error('Missing B24 caption management');
    this.tag = header[0]!;
    this.profileC = header[1] === 1;
    this.applyGroup(header.subarray(2), 0);
    if (!this.layout) throw Error('Unknown B24 caption language');
  }

  protected decode(data: Uint8Array, time: number) {
    // On a delay change the cached prefix may arrive again through the
    // normal transport queue. Reapplying a B24 statement can scroll twice,
    // discard its scheduled clear or replace a frame already on display.
    // Only a backwards jump can begin a replay. Consecutive groups at the
    // same PTS are meaningful and must retain their original ordering.
    const last = this.history.at(-1);
    if (this.replay < 0 && last && time < last.time) {
      this.replay = this.history.findIndex(group => group.time === time);
    }
    if (this.replay >= 0) {
      const expected = this.history[this.replay]!;
      if (expected.time === time && expected.data.length === data.length && expected.data.every((byte, i) => byte === data[i])) {
        if (++this.replay === this.history.length) this.replay = -1;
        return;
      }
      this.replay = -1;
    }
    this.applyGroup(data, time);
    if (last && time < last.time) {
      this.history.length = 0;
      this.historyBytes = 0;
    }
    this.history.push({ time, data });
    this.historyBytes += data.byteLength;
    while (this.history.length > 256 || this.historyBytes > 4 * 1024 * 1024) {
      this.historyBytes -= this.history.shift()!.data.byteLength;
    }
  }

  private applyGroup(data: Uint8Array, time: number) {
    if (this.management?.length === data.length && this.management.every((byte, i) => byte === data[i])) return;
    const caption = captionGroup(data);
    if (caption.tag === 'CaptionManagement') {
      const language = caption.languages.find(entry => entry.lang === this.tag);
      this.replace(time);
      this.layout = this.decoder = undefined;
      this.management = data.slice();
      if (!language) return;
      const name = language.iso_639_language_code.toLowerCase();
      const configuration = getTokenizeInformation(name, language.TCS, FeederOption.from());
      if (!configuration) throw Error('Unsupported B24 character encoding');
      const [association, tokenizer, initial] = configuration;
      this.downloaded = downloadedGlyphs(caption);
      // Management definitions are shared by all advertised languages.
      // A one-byte JIS DRCS set is not part of the UCS character space.
      tokenizer.tokenizeDataUnits(caption.units.filter(unit => unit.tag === 'DRCS'
        && (!language.TCS || unit.bytes === 2)));
      if (this.profileC && !language.TCS && association === 'ARIB') {
        // One-seg designates DRCS-1 in G0 and Kanji in G2.
        tokenizer.tokenizeStatement(Uint8Array.of(0x1b, 0x28, 0x20, 0x41, 0x1b, 0x24, 0x2a, 0x42));
      }
      this.decoder = tokenizer;
      this.layout = new AribLayout(initial, this.profileC, language.format - 1, language.rollup === 1,
        { association, language: name });
      return;
    }
    if (caption.lang !== this.tag || !this.management || caption.group !== this.management[0]! >> 7
      || !this.decoder || !this.layout) return;
    this.downloaded += downloadedGlyphs(caption);
    if (this.downloaded > 8 * 1024 * 1024) throw Error('B24 character memory limit exceeded');
    const tokens = this.decoder.tokenize(caption);
    this.layout.update(tokens, time, this.previous(time), (at, screen) => this.replace(at, screen));
  }

  protected override anchored(screen: AribScreen) {
    return screen.vertical || screen.marks.some(mark => mark.tag === 'Bitmap');
  }

  protected plane(screen: AribScreen) { return screen.plane; }

  protected cost(screen: AribScreen) {
    return screen.marks.reduce((sum, mark) => sum + 512 + (mark.tag === 'Character'
      ? mark.character.length * 2 : mark.binary.byteLength), 0);
  }

  protected flashing(screen: AribScreen) {
    return screen.marks.some(mark => mark.tag === 'Bitmap' ? !!mark.flc_colors.length : mark.state.flashing !== Flash.STOP);
  }

  protected async paint(canvas: OffscreenCanvas, screen: AribScreen, phase: number) {
    const context = canvas.getContext('2d')!;
    if (screen.info.association !== 'SBTVD' && screen.marks.some(mark => mark.tag === 'Character')) {
      await (japanese ??= loadJapanese());
    }
    let pixels = 0;
    for (const mark of screen.marks) {
      if (mark.tag === 'Bitmap') {
        const view = new DataView(mark.binary);
        pixels += view.getUint32(16) * view.getUint32(20);
        if (pixels > 8 * 1024 * 1024) throw Error('B24 bitmap memory limit exceeded');
        await drawPng(context, mark, phase);
        continue;
      }
      if (mark.tag === 'DRCS') {
        pixels += mark.width * mark.height;
        if (pixels > 8 * 1024 * 1024) throw Error('B24 character memory limit exceeded');
      }
      if (mark.state.flashing === (phase ? Flash.NORMAL : Flash.INVERTED)) {
        clear(context, mark, scale, screen.info, style);
        renderBackground(context, mark, scale, screen.info, style);
      } else {
        render(canvas, Path2D, scale, [mark], screen.info, style);
      }
    }
  }
}
