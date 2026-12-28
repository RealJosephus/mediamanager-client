import assert from 'node:assert/strict';
import test from 'node:test';
import { documentCueAt, documentText } from '../../packages/libmedia-custom/src/document-text.ts';
import { groupLocalMedia } from '../../packages/libmedia-custom/src/local-library.ts';
import { inspectSami, parseSami, samiStates } from '../../packages/libmedia-custom/src/sami.ts';
import { ttmlReader } from '../../packages/libmedia-custom/src/ttml.ts';
import { subtitleDelivery } from '../../packages/plugins/library-subtitles.mjs';

const signal = new AbortController().signal;
const header = '<SAMI><HEAD><SAMIParam>Metrics {time: ms; duration: 9000}</SAMIParam><STYLE><!--' +
  'P {color: white; text-align:center; font-size: 18pt; background:url(https://test.invalid/leak)}' +
  '.ENCC {Name: English; lang: en-US; SAMIType: CC; color: yellow} ' +
  '.KRCC {Name: Korean; lang: ko; SAMIType: CC} #Source {color: cyan} --></STYLE></HEAD><BODY>';

test('SAMI classes retain source lines, inline markup and independent clearing on random access', async () => {
  const script = header + '<SYNC start=1000><P class="KRCC">B<P class=EnCC ID=Source>Host' +
    '<P class=ENCC>One &amp; two<br><b>x</b><script>fail</script>' +
    '<SYNC START=2000><P class=encc>&nbsp;<p class=krcc>C' +
    '<SYNC START=4000 End=5250><P Class=ENCC style="color: red; position: absolute">Three' +
    '<SYNC start=6000><p id=Source class=ENCC>&nbsp;<p class=ENCC>Four</BODY></SAMI>';
  const input = new File([script], 'Show.smi');
  assert.deepEqual(await inspectSami(input, signal), [
    { channel: 'encc', language: 'en-US', title: 'English' }, { channel: 'krcc', language: 'ko', title: 'Korean' },
  ]);
  const doc = parseSami(script);
  const en = samiStates(doc, 'encc'), ko = samiStates(doc, 'krcc');
  assert.deepEqual(en.times, [1000, 2000, 4000, 5250, 6000, 9000]);
  const at = (time: number) => en.states[documentCueAt(en.times, time)] ?? [];
  assert.deepEqual(at(4000).map(p => p.children), [['Host'], ['Three']]);
  assert.deepEqual(at(9000), []);
  assert.deepEqual(at(6200).map(p => p.children), [['Four']]);
  assert.deepEqual(at(5250), []);
  assert.deepEqual(at(2000), []);
  assert.deepEqual(at(999.99), []);
  assert.equal(ko.states[1]![0]!.children[0], 'C');
  assert.equal(at(1000)[0]!.style.rules.color, 'cyan');
  assert.equal(at(1000)[1]!.style.rules.color, 'yellow');
  assert.equal(at(1000)[1]!.style.rules['background-color'], undefined);
  assert.equal(at(4200)[1]!.style.rules.color, 'red');
  assert.equal(at(4200)[1]!.style.rules.position, undefined);
  const parts = at(1999)[1]!.children;
  assert.deepEqual(parts.map(p => typeof p === 'string' ? p : p.tag), ['One & two', 'br', 'b']);
  assert.throws(() => samiStates(doc, 'missing'));
  assert.throws(() => parseSami('<sami><sync start=5><p>A<sync start=-2><p>B'));
  assert.throws(() => parseSami('<html><sync start=0><p>A'));
});

test('SAMI decodes EUC-KR, declared legacy encodings and UTF-16 in byte order', async () => {
  const korean = new Blob(['<sami><style>.KRCC{lang:ko}</style><sync start=0><p class=KRCC>',
    Uint8Array.of(0xc7, 0xd1, 0xb1, 0xdb), '</sami>']);
  assert.match(await documentText(korean, true, signal), /\ud55c\uae00/);
  const legacy = new Blob(['<SAMI><meta charset="windows-1252">', Uint8Array.of(0xe9), '</SAMI>']);
  assert.match(await documentText(legacy, true, signal), /\u00e9/);
  const content = '<?xml version="1.0"?><tt>Copy</tt>';
  assert.equal(await documentText(new Blob([Buffer.from('\ufeff' + content, 'utf16le').swap16()]), false, signal), content);
  await assert.rejects(documentText(korean, true, AbortSignal.abort()), { name: 'AbortError' });
});

test('TTML XML admission blocks entities, excessive nesting and untrusted image references', () => {
  const root = '<tt xmlns="http://www.w3.org/ns/ttml">';
  const read = (xml: string) => ttmlReader().reader.write(xml).close();
  assert.throws(() => read('<!DOCTYPE tt [<!ENTITY x "x">]>' + root + '</tt>'));
  assert.throws(() => read(root + '<div>'.repeat(66) + '</div>'.repeat(66) + '</tt>'));
  assert.throws(() => read(root + '<p style="constructor">A</p></tt>'));
  assert.throws(() => ttmlReader().image('https://test.invalid/image.png'));
  const { reader, hasContent } = ttmlReader();
  const elements: string[] = [], text: string[] = [];
  reader.onopentag = tag => elements.push(tag.uri + ' ' + tag.local);
  reader.ontext = value => text.push(value);
  reader.write('<tt xmlns="http://www.w3.org/2006/10/ttaf1"><body><div><p><![CDATA[1 < 2]]></p></div></body></tt>').close();
  assert.equal(hasContent(), true);
  assert.equal(elements[3], 'http://www.w3.org/ns/ttml p');
  assert.deepEqual(text, ['1 < 2']);
});

test('local and external timed documents follow the matching edition and actual wire format', () => {
  const files = ['A.mp4', 'A.smi', 'A.sami', 'A.en.ttml', 'A.fr.dfxp', 'B.mp4', 'B.en.ttml'].map(name => new File([], name));
  const media = groupLocalMedia(files, true);
  assert.deepEqual(media.map(m => m.captions.length), [4, 1]);
  const subtitles = subtitleDelivery(['smi', 'dfxp', 'vtt', 'xml'].map((ext, i) => ({
    Type: 'Subtitle', DeliveryMethod: 'External', DeliveryUrl: '/sub/' + i + '.' + ext, Index: i, Codec: 'ttml',
  })), (path: string) => new URL(path, 'https://test.invalid'), { item: 'a', edition: 'b', original: true, decoder: false });
  assert.deepEqual(subtitles.externalSubtitles.map(e => e.format), ['sami', 'ttml', 'vtt']);
});
