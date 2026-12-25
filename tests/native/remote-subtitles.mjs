import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { presentationGraphics, writeBilingualVobSub } from '../subtitles/bitmap-fixture.mjs';

const file = name => join(process.argv[2], name);
await writeFile(file('en.sup'), presentationGraphics());
await writeFile(file('fr.sup'), presentationGraphics({ x: 54, y: 80 }));
await writeBilingualVobSub(file('en.sup'), file('fr.sup'), file('film.idx'), file('film.sub'));
execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=3',
  '-map', '0:a', '-map', '0:a', '-c:a', 'flac', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=Main',
  '-metadata:s:a:1', 'language=fra', '-metadata:s:a:1', 'title=Commentary', file('film.mka')]);
