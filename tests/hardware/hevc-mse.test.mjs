import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { inspectLocalMedia } from '../../packages/libmedia-custom/src/local-media.ts';

test('Edge presents 4K60 HDR10 Main 10 frames through a platform MSE decoder', { timeout: 90000 }, async t => {
  const fixture = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'smptehdbars=size=3840x2160:rate=60',
    '-frames:v', '120', '-an', '-vf', 'format=yuv420p10le,setparams=range=limited:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-tag:v', 'hvc1',
    '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc',
    '-x265-params', 'log-level=error:pools=2:frame-threads=1:keyint=60:bframes=0:level-idc=5.1:high-tier=0:hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(8500,39850)B(6550,2300)R(35400,14600)WP(15635,16450)L(10000000,50):max-cll=1000,400',
    '-movflags', '+empty_moov+default_base_moof+frag_keyframe+skip_trailer+write_colr', '-f', 'mp4', 'pipe:1',
  ], { maxBuffer: 8 * 1024 * 1024, timeout: 40000 });
  assert.ifError(fixture.error);
  assert.equal(fixture.status, 0, fixture.stderr.toString());
  const bytes = fixture.stdout;
  const media = await inspectLocalMedia(new Blob([bytes]));
  assert.ok(media && !media.hasAudio);
  assert.match(media.contentType, /^video\/mp4; codecs="hvc1\.2\.[0-9a-f]+\.L153(?:\.[0-9a-f]{2})*"$/i);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#2',
    '-show_entries', 'stream=codec_name,profile,width,height,r_frame_rate,pix_fmt,color_space,color_transfer,color_primaries:frame_side_data=side_data_type',
    '-of', 'json', 'pipe:0'], { input: bytes, encoding: 'utf8' });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
  const { streams: [track], frames } = JSON.parse(probe.stdout);
  assert.deepEqual(track, { codec_name: 'hevc', profile: 'Main 10', width: 3840, height: 2160,
    pix_fmt: 'yuv420p10le', color_space: 'bt2020nc', color_transfer: 'smpte2084', color_primaries: 'bt2020', r_frame_rate: '60/1' });
  const metadata = frames.flatMap(frame => frame.side_data_list ?? []).map(item => item.side_data_type);
  assert.ok(metadata.includes('Mastering display metadata') && metadata.includes('Content light level metadata'));
  const server = createServer((request, response) => {
    if (request.url === '/fixture.mp4') response.writeHead(200, { 'Content-Type': 'video/mp4' }).end(bytes);
    else response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><video muted playsinline></video>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  t.after(async () => { await browser?.close(); await new Promise(resolve => server.close(resolve)); });
  browser = await chromium.launch({ channel: 'msedge' });
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  const properties = new Map(), errors = [];
  cdp.on('Media.playerPropertiesChanged', event => {
    for (const { name, value } of event.properties) properties.set(name, value);
  });
  cdp.on('Media.playerErrorsRaised', event => errors.push(...event.errors));
  await cdp.send('Media.enable');
  t.after(() => t.diagnostic(JSON.stringify({ browser: browser.version(), sha256: createHash('sha256').update(bytes).digest('hex'),
    properties: Object.fromEntries([...properties].filter(([key]) => /VideoDecoder|VideoTracks|Resolution/.test(key))), errors })));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const playback = await page.evaluate(async contentType => {
    const video = document.querySelector('video');
    const mediaSource = new MediaSource();
    const url = URL.createObjectURL(mediaSource);
    const once = (target, event) => new Promise(resolve => target.addEventListener(event, resolve, { once: true }));
    let timer;
    try {
      const failed = new Promise((_, reject) => {
        video.addEventListener('error', () => reject(new Error(video.error?.message)), { once: true });
        timer = setTimeout(() => reject(new Error('Timed out waiting for HEVC playback')), 15000);
      });
      return await Promise.race([failed, (async () => {
        const open = once(mediaSource, 'sourceopen');
        video.src = url;
        await open;
        const source = mediaSource.addSourceBuffer(contentType);
        const data = await (await fetch('/fixture.mp4')).arrayBuffer();
        const appended = once(source, 'updateend');
        source.appendBuffer(data);
        await appended;
        mediaSource.endOfStream();
        const ended = once(video, 'ended');
        await video.play();
        await ended;
        const quality = video.getVideoPlaybackQuality();
        const frame = new VideoFrame(video);
        try {
          return { width: video.videoWidth, height: video.videoHeight, total: quality.totalVideoFrames,
            dropped: quality.droppedVideoFrames, frameColor: frame.colorSpace.toJSON(),
            hdrDisplay: matchMedia('(dynamic-range: high)').matches };
        } finally { frame.close(); }
      })()]);
    } finally {
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    }
  }, media.contentType);
  t.diagnostic(JSON.stringify(playback));
  assert.equal(playback.width, 3840);
  assert.equal(playback.height, 2160);
  assert.equal(playback.total, 120);
  assert.ok(playback.total - playback.dropped > 0);
  assert.deepEqual(playback.frameColor, { fullRange: false, matrix: 'bt2020-ncl', primaries: 'bt2020', transfer: 'pq' });
  assert.equal(properties.get('kIsPlatformVideoDecoder'), 'true');
  assert.match(properties.get('kVideoDecoderName') ?? '', /^(VDAVideoDecoder|D3D11VideoDecoder|MediaFoundationVideoDecoder|VideoToolboxVideoDecoder)$/);
  assert.deepEqual(errors, []);
});
