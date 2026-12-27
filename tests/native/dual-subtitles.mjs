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
await writeFile(join(directory, 'lower.sup'), presentationGraphics({ x: 300, y: 348 }));
