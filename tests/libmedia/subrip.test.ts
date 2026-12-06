import assert from 'node:assert/strict';
import test from 'node:test';
import { subRipToWebVtt } from '../../packages/libmedia-custom/src/subrip.ts';
import { utf8WebVtt } from '../../packages/libmedia-custom/src/subtitle-text.ts';

test('preserves UTF-8 WebVTT bytes and converts either UTF-16 byte order for playback', async () => {
  const text = 'WEBVTT\r\n\r\n00:00:00.000 --> 00:00:02.000\r\nCaf\u00e9 \u6771\u4eac\r\n';
  class Utf8Track extends File {
    override async arrayBuffer(): Promise<ArrayBuffer> { throw Error('Read the full UTF-8 track'); }
  }
  const untouched = await utf8WebVtt(new Utf8Track([text], 'Film.VTT'));
  assert.deepEqual(Buffer.from(await untouched.arrayBuffer()), Buffer.from(text));
  const utf16 = Buffer.from('\ufeff' + text, 'utf16le');
  for (const data of [utf16, Buffer.from(utf16).swap16()]) {
    const track = await utf8WebVtt(new File([Uint8Array.from(data)], 'Film.VTT'));
    assert.equal(track.name, 'Film.vtt');
    assert.equal(track.type, 'text/vtt');
    assert.deepEqual(Buffer.from(await track.arrayBuffer()), Buffer.from(text));
  }
});

test('rejects empty or malformed subtitles when no timed cue can be displayed', async () => {
  for (const text of ['', 'a title without timing', '1\n00:00:02,000 --> 00:00:01,000\nReversed',
    '1\n00:00:00,000 --> 00:00:02,000\n']) {
    await assert.rejects(subRipToWebVtt(new File([text], 'Film.srt')), /no readable cues/);
  }
});

test('converts timed SubRip blocks across Unicode encodings without changing dialogue punctuation or line breaks', async () => {
  const text = '\ufeff1\r\n0:00:00,01 --> 00:00:04,125 X1:0 X2:320 Y1:20 Y2:60\r\n<i>Café, 1,25</i>\r\nLeft --> right' +
    '\r\n \r\n2\r\n00:70:00,000 --> 00:71:00,000\r\nInvalid minutes' +
    '\r\n\r\n3\r\n00:00:01,000 --> 00:00:00,500\r\nReversed' +
    '\r\n\r\n00:00:02.500-->00:00:05.250\r\nOverlapping cue';
  const utf16 = Buffer.from(text, 'utf16le');
  for (const data of [Buffer.from(text), utf16, Buffer.from(utf16).swap16()]) {
    const result = await subRipToWebVtt(new File([Uint8Array.from(data)], 'Movie.fr.SRT'));
    assert.equal(result.name, 'Movie.fr.vtt');
    assert.equal(result.type, 'text/vtt');
    assert.equal(await result.text(), 'WEBVTT\n\n1\n00:00:00.010 --> 00:00:04.125\n<i>Café, 1,25</i>\nLeft --&gt; right\n\n' +
      '00:00:02.500 --> 00:00:05.250\nOverlapping cue\n\n');
  }
});
