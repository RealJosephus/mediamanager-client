import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { aribProgram, closedCaptionProgram, teletextProgram } from '../subtitles/transport-fixture.mjs';

writeFileSync(join(process.argv[2], 'teletext.ts'), teletextProgram());
writeFileSync(join(process.argv[2], 'arib.ts'), aribProgram());
writeFileSync(join(process.argv[2], 'cc.ts'), closedCaptionProgram(false, true));
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'mpegts', '-i', 'pipe:0', '-c:v', 'copy',
  join(process.argv[2], 'cc.mp4')], { input: closedCaptionProgram() });
