import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const firstSequence = 9007199254740993n;
const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');

export async function serveHlsFixture(page, directory, live) {
  const init = await readFile(join(directory, 'init.mp4'));
  const parts = await Promise.all([0, 1, 2].map(i => readFile(join(directory, `part${i}.m4s`))));
  const ivs = [];
  const ranges = [`bytes=0-${init.length - 1}`];
  const segments = [];
  const chunks = [init];
  let offset = init.length;
  for (const [i, part] of parts.entries()) {
    const iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(firstSequence + BigInt(i), 8);
    ivs.push(iv.toString('hex'));
    const cipher = createCipheriv('aes-128-cbc', key, iv);
    const bytes = Buffer.concat([cipher.update(part), cipher.final()]);
    chunks.push(bytes);
    segments.push({ offset, length: bytes.length });
    ranges.push(`bytes=${offset}-${offset + bytes.length - 1}`);
    offset += bytes.length;
  }
  const resource = Buffer.concat(chunks);
  const requests = [];
  let playlists = 0, keys = 0;
  await page.route('**/hls/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/hls/sample.m3u8') {
      playlists++;
      const start = live && playlists > 1 ? 1 : 0;
      const end = live && playlists === 1 ? 2 : 3;
      const lines = [
        '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:1',
        `#EXT-X-MEDIA-SEQUENCE:${firstSequence + BigInt(start)}`,
        `#EXT-X-MAP:URI="media.mp4",BYTERANGE="${init.length}@0"`,
        '#EXT-X-KEY:METHOD=AES-128,URI="key"',
      ];
      for (let i = start; i < end; i++) {
        const segment = segments[i];
        const range = i === start ? `${segment.length}@${segment.offset}` : String(segment.length);
        lines.push('#EXTINF:1,', `#EXT-X-BYTERANGE:${range}`, 'media.mp4');
      }
      if (end === 3) lines.push('#EXT-X-ENDLIST');
      return route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: lines.join('\n') + '\n' });
    }
    if (path === '/hls/key') {
      keys++;
      return route.fulfill({ contentType: 'application/octet-stream', body: key });
    }
    if (path === '/hls/media.mp4') {
      const range = route.request().headers().range;
      requests.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
      if (!match || !ranges.includes(range)) return route.fulfill({ status: 416 });
      const [from, to] = match.slice(1).map(Number);
      return route.fulfill({ status: 206, headers: {
        'Content-Type': 'video/mp4', 'Content-Range': `bytes ${from}-${to}/${resource.length}`,
      }, body: resource.subarray(from, to + 1) });
    }
    return route.fulfill({ status: 404 });
  });
  return {
    requests,
    verify(decryptions) {
      assert.equal(playlists, live ? 2 : 1);
      assert.equal(keys, 1);
      assert.deepEqual(requests, ranges);
      const starts = [];
      for (const { block, iv } of decryptions) {
        const firstBlock = Buffer.from(block, 'hex');
        const part = chunks.findIndex((bytes, i) => i > 0 && bytes.includes(firstBlock));
        assert.ok(part > 0, 'Each decrypted chunk must belong to a served encrypted segment');
        const at = chunks[part].indexOf(firstBlock);
        assert.equal(at % 16, 0);
        if (at === 0) starts.push(iv);
        else assert.equal(iv, chunks[part].subarray(at - 16, at).toString('hex'), 'CBC continuation must use the preceding cipher block');
      }
      assert.deepEqual(starts, ivs);
      return createHash('sha256').update(resource).digest('hex');
    },
  };
}
