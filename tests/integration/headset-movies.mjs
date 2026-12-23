import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeDirectVideoProfiles } from '../../apps/tauri/playback/library-profiles.ts';
import { allowsDepthFromSource, detectHeadsetLayout } from '../../apps/web/src/headset-layout.ts';

const videoLimits = { maxWidth: 8192, maxHeight: 8192, maxFrameRate: 60, maxBitDepth: 10,
  videoCodecs: ['hevc', 'av1', 'vp9', 'h264'] };
const directVideoProfiles = nativeDirectVideoProfiles.map(profile => ({ ...profile,
  videoCodecs: profile.videoCodecs.filter(codec => videoLimits.videoCodecs.includes(codec)) }));
export const headsetProfile = { directVideoProfiles, videoLimits };

export async function makeHeadsetMovies(media) {
  const panoramas = await Promise.all(videoLimits.videoCodecs.map(async codec => {
    const title = 'Cloud panorama ' + codec.toUpperCase();
    const folder = join(media, title + ' (2026)');
    await mkdir(folder);
    await writeFile(join(folder, 'movie.nfo'), `<movie><title>${title}</title><year>2026</year><lockdata>true</lockdata></movie>`);
    const name = title + ' (2026).VR180.FSBS.mp4';
    return { title, codec, name, path: join(folder, name) };
  }));
  execFileSync('python3', ['tests/native/headset_8k.py', ...panoramas.map(movie => movie.path)], { stdio: 'inherit' });
  return panoramas;
}

export async function verifyOriginalRanges(url, path) {
  const bytes = await readFile(path);
  // Read the tail first, then split the earlier payload in the middle of a packet.
  const split = Math.floor(bytes.length / 2) + 17;
  for (const [start, end] of [[split, bytes.length - 1], [0, split - 1]]) {
    const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, redirect: 'error' });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), `bytes ${start}-${end}/${bytes.length}`);
    const received = Buffer.from(await response.arrayBuffer());
    assert.ok(received.equals(bytes.subarray(start, end + 1)), `Original bytes ${start}-${end} changed`);
  }
}

// Check the request and its response together. Do not retain headers, item URLs
// or tokens in test diagnostics. Use the same files as Android's decoder suite.
export function observeHeadset() {
  let scan, observing = false;
  return {
    observe(options, sources) {
      if (!observing) return;
      const profile = JSON.parse(options.body).DeviceProfile;
      const video = sources?.[0]?.MediaStreams?.find(track => track.Type === 'Video');
      scan = { video, conditions: profile?.CodecProfiles?.find(row => row.Type === 'Video') };
    },
    async verify(t, catalog, movies, find, origin) {
      for (const { title, codec, name, path } of movies) {
        await t.test(`the headset receives scanned 8192x4096 10-bit ${codec} at 60 fps without transcoding`, async () => {
          const item = await find(title);
          assert.equal(item?.title, title);
          scan = undefined;
          let stream;
          observing = true;
          try { stream = await catalog.prepare(item.id, 0, [], true, headsetProfile); }
          finally { observing = false; }
          try {
            assert.equal(stream.playMethod, 'DirectPlay');
            assert.equal(stream.extension, 'mp4');
            assert.equal(new URL(stream.url).origin, origin);
            assert.equal(stream.spatialVideo?.fileName, name);
            assert.deepEqual(scan?.conditions, {
              Type: 'Video', Codec: 'hevc,av1,vp9,h264',
              Conditions: Object.entries({ Width: 8192, Height: 8192, VideoFramerate: 60, VideoBitDepth: 10 })
                .map(([Property, limit]) => ({ Property, Condition: 'LessThanEqual', Value: String(limit), IsRequired: false })),
            });
            const { video } = scan;
            assert.equal(video?.Codec, codec);
            assert.deepEqual([video.Width, video.Height, video.BitDepth, video.AverageFrameRate ?? video.RealFrameRate],
              [8192, 4096, 10, 60]);
            const { fileName, packing } = stream.spatialVideo;
            assert.deepEqual(detectHeadsetLayout(fileName, null, null, undefined, video.Width / video.Height, packing),
              { projection: '180', packing: 'full-sbs', swapEyes: false });
            assert.equal(allowsDepthFromSource(fileName, packing), false);
            await verifyOriginalRanges(stream.url, path);
          } finally {
            scan = undefined;
            await catalog.update(stream.id, 'stop', 0, true);
          }
        });
      }
    },
  };
}
