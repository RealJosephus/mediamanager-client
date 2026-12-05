import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { createEngineServer } from './engine-server.mjs';
import { boxes, fragmentSampleDurations, withHdrBoxes, verifyHdrBoxes } from './mp4-metadata.mjs';

const server = createEngineServer(process.env.LIBMEDIA_DIST);
let browser;
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await new Promise(resolve => server.close(resolve)); });

function videoPackets(buffer) {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_packets', '-show_data_hash', 'sha256',
    '-show_entries', 'packet=data_hash,dts_time,pts_time', '-of', 'json', 'pipe:0'], { input: buffer });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr.toString());
  return JSON.parse(probe.stdout).packets;
}

function packetHashes(buffer) {
  return videoPackets(buffer).map(packet => packet.data_hash);
}

test('presents 60 fps VOD through grouped SourceBuffer appends with every timed picture intact', { timeout: 45000 }, async t => {
  const encoded = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=60',
    '-frames:v', '241', '-c:v', 'libvpx-vp9', '-cpu-used', '8', '-threads', '1', '-g', '60', '-an',
    '-movflags', '+empty_moov+default_base_moof+frag_keyframe+skip_trailer', '-f', 'mp4', 'pipe:1']);
  assert.ifError(encoded.error);
  assert.equal(encoded.status, 0, encoded.stderr.toString());
  const input = withHdrBoxes(encoded.stdout);
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { window.CHEAP_DISABLE_THREAD = true; window.CHEAP_HEAP_INITIAL = 256; });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const result = await page.evaluate(async base64 => {
    const appends = [];
    const append = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function(data) {
      const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      appends.push(Array.from(bytes));
      return append.call(this, data);
    };
    const container = document.querySelector('#player');
    const player = new AVPlayer({ container, wasmBaseUrl: location.origin, enableWorker: false, checkUseMSE: () => true });
    let timer;
    try {
      await player.load(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], 'video.mp4'));
      const ended = new Promise((resolve, reject) => {
        player.on(AVPlayer.Events.ENDED, resolve);
        player.on(AVPlayer.Events.ERROR, () => reject(Error('MSE playback failed')));
        timer = setTimeout(() => reject(Error('Video did not drain its last fragment')), 18000);
      });
      await Promise.all([ended, player.play({ audio: false, video: true, subtitle: false })]);
      const video = container.querySelector('video');
      return { appends, width: video.videoWidth, ended: video.ended, time: video.currentTime };
    } finally {
      clearTimeout(timer);
      await player.destroy();
      SourceBuffer.prototype.appendBuffer = append;
    }
  }, input.toString('base64'));
  const chunks = result.appends.map(bytes => Buffer.from(bytes));
  const fragments = chunks.map(chunk => boxes(chunk, 0, chunk.length).filter(box => box.type === 'moof').length);
  const grouped = fragments.filter(count => count >= 2 && count <= 4).length;
  assert.ok(grouped >= 15 && chunks.length < 150, JSON.stringify(fragments));
  assert.ok(result.ended && result.width === 128 && result.time >= 4);
  verifyHdrBoxes(chunks);
  const output = Buffer.concat(chunks);
  const expected = videoPackets(input), actual = videoPackets(output);
  const expectedDurations = fragmentSampleDurations(input), durations = fragmentSampleDurations(output);
  assert.equal(expected.length, 241);
  assert.equal(durations.length, 241);
  assert.equal(expectedDurations.length, 241);
  assert.deepEqual(actual.map(p => p.data_hash), expected.map(p => p.data_hash));
  for (const [i, packet] of actual.entries()) {
    assert.ok(Math.abs(durations[i] - expectedDurations[i]) <= 0.001, `Packet ${i} duration: ${durations[i]} vs ${expectedDurations[i]}`);
    for (const field of ['dts_time', 'pts_time']) {
      assert.ok(Math.abs(Number(packet[field]) - Number(expected[i][field])) <= 0.001, `Packet ${i} ${field}`);
    }
  }
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ pictures: actual.length, appends: chunks.length, grouped, time: result.time,
    inputSha256: createHash('sha256').update(input).digest('hex') }));
});

function dolbyContent(buffer) {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_streams', '-show_packets',
    '-show_entries', 'stream=codec_tag_string,width,height:stream_side_data:packet=pos,size', '-of', 'json', 'pipe:0'], { input: buffer });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr.toString());
  const { streams: [stream], packets } = JSON.parse(probe.stdout);
  const config = stream.side_data_list.find(item => item.side_data_type === 'DOVI configuration record');
  const rpus = [];
  for (const packet of packets) {
    const start = Number(packet.pos), end = start + Number(packet.size);
    for (let at = start; at < end;) {
      const size = buffer.readUInt32BE(at);
      at += 4;
      assert.ok(size >= 2 && at + size <= end);
      if (((buffer[at] >> 1) & 63) === 62) rpus.push(createHash('sha256').update(buffer.subarray(at, at + size)).digest('hex'));
      at += size;
    }
  }
  return { entry: stream.codec_tag_string, width: stream.width, height: stream.height,
    profile: config.dv_profile, level: config.dv_level, compatibility: config.dv_bl_signal_compatibility_id, rpus };
}

async function remux(t, input) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { window.CHEAP_DISABLE_THREAD = true; window.CHEAP_HEAP_INITIAL = 512; });
  await page.goto(`http://127.0.0.1:${server.address().port}/remux`);
  const bytes = await page.evaluate(async base64 => {
    const transcoder = new AVTranscoder({ wasmBaseUrl: location.origin });
    const root = await navigator.storage.getDirectory();
    const name = 'remux.mp4';
    const handle = await root.getFileHandle(name, { create: true });
    let timeout;
    try {
      await transcoder.ready();
      const file = new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], 'fixture.mp4');
      const id = await transcoder.addTask({ input: { file }, output: {
        file: handle, format: 'mp4', video: { codec: 'copy' }, audio: { disable: true },
        formatOptions: { fragment: true, defaultBaseIsMoof: true, hasTfra: false },
      } });
      const ended = new Promise((resolve, reject) => {
        transcoder.on(AVTranscoder.Events.TASK_ENDED, resolve);
        transcoder.on(AVTranscoder.Events.TASK_ERROR, (_, error) => reject(new Error(String(error))));
        timeout = setTimeout(() => reject(new Error('Remux did not reach EOF')), 15000);
      });
      await Promise.all([ended, transcoder.startTask(id)]);
      const output = await handle.getFile();
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.readAsDataURL(output);
      });
    } finally {
      clearTimeout(timeout);
      await transcoder.destroy();
      await root.removeEntry(name);
    }
  }, input.toString('base64'));
  assert.deepEqual(errors, []);
  return Buffer.from(bytes, 'base64');
}

// Chromium's media/test/data/README.md identifies these two Dolby Glass Blowing samples and their source.
// The tests download the pinned inputs into memory. Only digests are retained in the CI receipt.
for (const [id, profile, entry, compatibility, sha256] of [
  ['5', 5, 'dvh1', 0, 'd21fc3938a813b6ce25efe890074b23d966a5828c9a3d33de7e8591a25dd2036'],
  ['8-1', 8, 'hvc1', 1, '2cbedc36cf1ec2fdaaa54d26942ff93faeda4d4b2baf9fd25ee74bfebc15287e'],
]) {
  test(`retains the picture packets and frame-by-frame Dolby RPU for profile ${id}`, { timeout: 90000 }, async t => {
    const base = 'https://raw.githubusercontent.com/chromium/chromium/bb103a307b5c91b9745d3e74ad5401e50c1132b9/media/test/data/';
    const url = base + 'glass-blowing2-dolby-vision-profile-' + id + '-frag.mp4';
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    assert.equal(response.status, 200);
    const input = Buffer.from(await response.arrayBuffer());
    assert.equal(createHash('sha256').update(input).digest('hex'), sha256);
    const original = dolbyContent(input);
    assert.deepEqual([original.entry, original.profile, original.level, original.compatibility, original.width, original.height],
      [entry, profile, 5, compatibility, 1920, 1080]);
    const expected = packetHashes(input);
    assert.equal(original.rpus.length, 120);
    assert.equal(expected.length, 120);
    const result = await remux(t, input);
    assert.deepEqual(dolbyContent(result), original);
    assert.deepEqual(packetHashes(result), expected);
    t.diagnostic(JSON.stringify({ url, sha256, entry, profile, compatibility, packets: expected.length, rpus: original.rpus.length,
      rpuDigest: createHash('sha256').update(original.rpus.join('\n')).digest('hex') }));
  });
}

for (const [profile, entry, type, flags] of [
  [5, 'dvh1', 'dvcC', 0], [8, 'hvc1', 'dvvC', 0x14], [8, 'dvhe', 'dvvC', 0x40], [8, 'hev1', 'dvvC', 0x10],
]) {
  test(`remuxes ${entry} with a profile ${profile} configuration and unchanged HEVC packets`, { timeout: 45000 }, async t => {
    const config = Buffer.alloc(24);
    config.set([1, 0, profile << 1, (9 << 3) | 5, flags]);
    const extra = { [type]: config };
    const input = withHdrBoxes(await readFile(join(process.env.COLOR_FIXTURE_DIR, 'hevc.mp4')),
      { sourceEntry: 'hvc1', entry, extra });
    const result = await remux(t, input);
    verifyHdrBoxes([result], { entry, extra });
    const expected = packetHashes(input);
    assert.equal(expected.length, 8);
    assert.deepEqual(packetHashes(result), expected);
    t.diagnostic(JSON.stringify({ entry, profile, packets: expected.length, inputSha256: createHash('sha256').update(input).digest('hex') }));
  });
}
