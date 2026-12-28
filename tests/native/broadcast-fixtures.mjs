import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { crc32, deflateSync } from 'node:zlib';
import { aribProgram, closedCaptionProgram, teletextProgram } from '../subtitles/transport-fixture.mjs';

writeFileSync(join(process.argv[2], 'teletext.ts'), teletextProgram());
writeFileSync(join(process.argv[2], 'arib.ts'), aribProgram());
writeFileSync(join(process.argv[2], 'cc.ts'), closedCaptionProgram(false, true));
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'mpegts', '-i', 'pipe:0', '-c:v', 'copy',
  join(process.argv[2], 'cc.mp4')], { input: closedCaptionProgram() });

const root = process.argv[2];
const timed = (name, contents) => {
  const path = join(root, name);
  writeFileSync(path, contents);
  return path;
};
function png() {
  const be = n => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(n); return bytes; };
  const chunk = (id, payload) => {
    const data = Buffer.concat([Buffer.from(id), payload]);
    return Buffer.concat([be(payload.length), data, be(crc32(data))]);
  };
  const pixels = Buffer.alloc(16 * 65);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 5; x++)
    pixels.set([0, 255, 0, 255], y * 65 + 1 + x * 4);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([be(16), be(16), Buffer.from([8, 6, 0, 0, 0])])),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

timed('sides.smi', '<SAMI><HEAD><STYLE><!-- .ENCC {Name: EnglishVoice; lang:en; color:red}' +
  '.FRCC {Name: FrenchVoice; lang:fr; color:cyan} #Source {font-size:12pt} --></STYLE></HEAD><BODY>' +
  '<SYNC Start=0><P Class=ENCC ID=Source>Host<P Class=ENCC>North &amp; South<P Class=FRCC><b>Nord</b>' +
  '<script>ignored</script><img src="https://test.invalid/leak">' +
  '<SYNC Start=4200><P Class=ENCC>&nbsp;<P Class=FRCC>&nbsp;' +
  '<SYNC Start=5000><P Class=ENCC>Reprise<P Class=FRCC>Suite</BODY></SAMI>');
timed('regions.dfxp', [
  '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling"',
  ' xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:frameRate="25" ttp:tickRate="10" xml:lang="en"',
  ' xmlns:smpte="http://www.smpte-ra.org/schemas/2052-1/2010/smpte-tt">',
  '<head><metadata><smpte:image xml:id="icon" imagetype="PNG" encoding="Base64">',
  png(), '</smpte:image></metadata>',
  '<styling><style xml:id="ink" tts:color="yellow" tts:fontSize="110%"/></styling><layout>',
  '<region xml:id="vertical" tts:origin="70% 8%" tts:extent="20% 70%" tts:writingMode="tbrl"/>',
  '<region xml:id="logo" tts:origin="20% 20%" tts:extent="40% 40%"/></layout></head>',
  '<body><div region="vertical"><p begin="00:00:01:00" dur="75f" style="ink"><span>VERT</span></p></div>',
  '<div begin="55t" end="85t" region="logo" smpte:backgroundImage="#icon"/></body></tt>',
].join(''));

const phrases = timed('phrases.srt', '1\n00:00:00,000 --> 00:00:04,000\n<i>First</i>\n\n2\n00:00:06,000 --> 00:00:09,000\nLast\n\n');
const answers = timed('answers.srt', '1\n00:00:01,000 --> 00:00:03,000\n<b>Reply</b>\n\n2\n00:00:05,000 --> 00:00:08,000\nAgain\n\n');
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=12:d=12',
  '-i', phrases, '-i', answers, '-map', '0:v', '-map', '1:s', '-map', '2:s', '-c:v', 'libx264', '-g', '12',
  '-threads', '1', '-pix_fmt', 'yuv420p', '-c:s:0', 'mov_text', '-c:s:1', 'ttml', '-tag:s:1', 'stpp',
  '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=fra', join(root, 'documents.mp4')]);
