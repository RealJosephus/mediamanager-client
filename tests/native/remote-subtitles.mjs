import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { presentationGraphics, writeBilingualVobSub } from '../subtitles/bitmap-fixture.mjs';

const file = name => join(process.argv[2], name);
await writeFile(file('en.sup'), presentationGraphics());
await writeFile(file('fr.sup'), presentationGraphics({ x: 54, y: 80 }));
await writeBilingualVobSub(file('en.sup'), file('fr.sup'), file('film.idx'), file('film.sub'));
