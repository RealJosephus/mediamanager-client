import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDirectStreamUrl } from '../../apps/web/src/direct-stream.ts';

test('parseDirectStreamUrl accepts HTTP(S) media and adaptive stream URLs and rejects unsafe schemes', () => {
  assert.equal(parseDirectStreamUrl(''), null);
  assert.equal(parseDirectStreamUrl('   '), null);
  assert.equal(parseDirectStreamUrl('not-a-url'), null);
  assert.equal(parseDirectStreamUrl('file:///C:/Movies/film.mkv'), null);
  assert.equal(parseDirectStreamUrl('javascript:alert(1)'), null);
  assert.equal(parseDirectStreamUrl('data:video/mp4;base64,AAAA'), null);

  const hls = parseDirectStreamUrl(' https://cdn.example.com/live/master.m3u8?token=abc ', type => type === 'video/mp4');
  assert.deepEqual(hls, {
    url: 'https://cdn.example.com/live/master.m3u8?token=abc',
    title: 'master.m3u8',
    extension: 'm3u8',
    isHls: true,
    contentType: undefined,
  });

  const mp4 = parseDirectStreamUrl('http://192.168.1.10:8096/media/My%20Film.mp4', type => type === 'video/mp4');
  assert.deepEqual(mp4, {
    url: 'http://192.168.1.10:8096/media/My%20Film.mp4',
    title: 'My Film.mp4',
    extension: 'mp4',
    isHls: false,
    contentType: 'video/mp4',
  });

  const bareHost = parseDirectStreamUrl('https://streams.example.org/');
  assert.deepEqual(bareHost, {
    url: 'https://streams.example.org/',
    title: 'streams.example.org',
    extension: undefined,
    isHls: false,
    contentType: undefined,
  });
});
