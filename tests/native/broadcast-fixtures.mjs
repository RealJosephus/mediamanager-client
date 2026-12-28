import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { teletextProgram } from '../subtitles/transport-fixture.mjs';

writeFileSync(join(process.argv[2], 'teletext.ts'), teletextProgram());
