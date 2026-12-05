import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { createEngineServer } from './engine-server.mjs';
import { withHdrBoxes, verifyHdrBoxes } from './mp4-metadata.mjs';

const server = createEngineServer(process.env.LIBMEDIA_DIST);
let browser;
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await new Promise(resolve => server.close(resolve)); });

function packetHashes(buffer) {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_packets', '-show_data_hash', 'sha256',
    '-show_entries', 'packet=data_hash', '-of', 'json', 'pipe:0'], { input: buffer });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr.toString());
  return JSON.parse(probe.stdout).packets.map(packet => packet.data_hash);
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
        return Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
      } finally {
        clearTimeout(timeout);
        await transcoder.destroy();
        await root.removeEntry(name);
      }
    }, input.toString('base64'));
    const result = Buffer.from(bytes);
    verifyHdrBoxes([result], { entry, extra });
    const expected = packetHashes(input);
    assert.equal(expected.length, 8);
    assert.deepEqual(packetHashes(result), expected);
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ entry, profile, packets: expected.length, inputSha256: createHash('sha256').update(input).digest('hex') }));
  });
}
