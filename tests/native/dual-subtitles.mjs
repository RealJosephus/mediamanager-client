import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { presentationGraphics } from '../subtitles/bitmap-fixture.mjs';

// Two independently decoded tracks, both active from 0 to 6 seconds.
// The ASS contains only a vector drawing. A text conversion cannot pass.
const directory = process.argv[2];
await writeFile(join(directory, 'upper.ass'), String.raw`[Script Info]
ScriptType: v4.00+
PlayResX: 256
PlayResY: 144

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,sans-serif,14,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:06.00,Caption,,0,0,0,,{\an7\pos(100,24)\p1}m 0 0 l 56 0 56 20 0 20
`);
// Preserve the same white 120x48 graphic at (300,348), but put it on a
// full-frame transparent PGS canvas. Translating either plane now moves
// invisible padding offscreen. Cropping before scaling changes the edges.
const input = presentationGraphics({ x: 300, y: 348 });
const u16 = n => [n >> 8, n & 255];
const clear = n => [0, 0x40 | (n >> 8), n & 255];
const rows = [];
for (let y = 0; y < 480; y++) {
  if (y >= 348 && y < 396) rows.push(...clear(300), 0, 0xc0, 120, 1, ...clear(300));
  else rows.push(...clear(720));
  rows.push(0, 0);
}
const output = [];
for (let offset = 0; offset < input.length;) {
  const header = Buffer.from(input.subarray(offset, offset + 13));
  const size = header.readUInt16BE(11);
  let body = Buffer.from(input.subarray(offset + 13, offset + 13 + size));
  if (header[10] === 0x16 && body[10]) body.fill(0, 15, 19);
  if (header[10] === 0x17) body = Buffer.from([1, 0, 0, 0, 0, 0, ...u16(720), ...u16(480)]);
  if (header[10] === 0x15) {
    body = Buffer.from([0, 0, 0, 0xc0, 0, ...u16(rows.length + 4), ...u16(720), ...u16(480), ...rows]);
  }
  header.writeUInt16BE(body.length, 11);
  output.push(header, body);
  offset += 13 + size;
}
await writeFile(join(directory, 'lower.sup'), Buffer.concat(output));
