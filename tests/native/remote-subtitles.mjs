import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { presentationGraphics, writeBilingualVobSub } from '../subtitles/bitmap-fixture.mjs';

const file = name => join(process.argv[2], name);

// Probe the same native libraries that the desktop player will load. A raw
// display spans several same-PTS packets. Its END must never replace its PCS
// in the seek index, and a normal clear can depend on that earlier epoch.
async function checkSupSeeks() {
  const sup = presentationGraphics(), segments = [];
  for (let at = 0; at < sup.length; at += 13 + sup.readUInt16BE(at + 11)) {
    const time = sup.readUInt32BE(at + 2), type = sup[at + 10];
    if (time === 90000 * 9) {
      // The next acquisition is decoded early but must not be visible at 8.5s.
      sup.writeUInt32BE(90000 * 8, at + 6);
      if (type === 0x16) sup[at + 13 + 7] = 0x40;
    }
    segments.push([at, type === 0x16 && (time === 0 || time === 90000 * 9)]);
  }
  await writeFile(file('seek.sup'), sup);
  const { packets } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-read_intervals',
    '2%+#5,8.5%+#7,10%+#5,2%+#5', '-show_packets', '-show_entries', 'packet=pos,flags', '-of', 'json', file('seek.sup')]));
  assert.deepEqual(packets.map(packet => [Number(packet.pos), packet.flags.includes('K')]), [
    ...segments.slice(0, 5), ...segments.slice(0, 7), ...segments.slice(7, 12), ...segments.slice(0, 5),
  ], 'raw PGS must seek to complete display sets in both directions');
}

await checkSupSeeks();
await writeFile(file('en.sup'), presentationGraphics());
await writeFile(file('fr.sup'), presentationGraphics({ x: 54, y: 80 }));
await writeBilingualVobSub(file('en.sup'), file('fr.sup'), file('film.idx'), file('film.sub'));
execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=3',
  '-map', '0:a', '-map', '0:a', '-c:a', 'flac', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=Main',
  '-metadata:s:a:1', 'language=fra', '-metadata:s:a:1', 'title=Commentary', file('film.mka')]);

// Map independent ASS, PGS and VobSub streams into one movie. The controls
// below intentionally have a common center. It is not possible to pass the
// display test by placing all bitmap tracks at their authored positions.
if (process.platform === 'linux') {
  const script = [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 320', 'PlayResY: 180', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Box,sans-serif,10,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1',
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const box = (x, y, w, h, color = 'FFFFFF') =>
    'Dialogue: 0,0:00:00.00,0:00:15.00,Box,,0,0,0,,{\\pos(' + x + ',' + y + ')\\an7\\1c&H' +
      color + '&\\p1}m 0 0 l ' + w + ' 0 ' + w + ' ' + h + ' 0 ' + h;
  for (const [name, shapes] of [
    ['blue', [box(134, 78, 52, 24, 'FF0000')]],
    ['white', [box(126, 78, 68, 24)]],
    ['border', [box(0, 0, 320, 4), box(0, 176, 320, 4), box(0, 4, 4, 172), box(316, 4, 4, 172)]],
    ['opaque', [box(0, 0, 320, 180)]],
  ]) {
    await writeFile(file(name + '.ass'), [...script, ...shapes, ''].join('\n'));
  }
  const red = presentationGraphics();
  for (let offset = 0; offset < red.length; offset += 13 + red.readUInt16BE(offset + 11)) {
    if (red[offset + 10] === 0x14) red.set([81, 240, 90], offset + 13 + 8); // Y, Cr, Cb for palette entry 1
  }
  await writeFile(file('red.sup'), red);
  const inputs = ['blue.ass', 'white.ass', 'en.sup', 'red.sup', 'film.idx', 'border.ass', 'opaque.ass'];
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=lime:s=320x180:r=8:d=16',
    ...inputs.flatMap(name => ['-i', file(name)]), '-map', '0:v', ...inputs.flatMap((_, i) => ['-map', (i + 1) + ':s:0']),
    '-c:v', 'ffv1', '-threads', '1', '-g', '1', '-c:s', 'copy', '-cluster_time_limit', '1000',
    '-max_interleave_delta', '0', '-cues_to_front', '1', file('collision.mkv')]);
}
