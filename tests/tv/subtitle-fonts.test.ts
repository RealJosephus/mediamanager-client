import assert from 'node:assert/strict';
import test from 'node:test';
import { loadNativeFonts, type FontCommand } from '../../apps/tauri/playback/subtitle-fonts.ts';

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const block = 96 * 1024;
const attachment = { url: 'https://media.test/attachment?token=private', attachment: true, fileName: 'subtitle.ttc' } as const;
const fallback = { url: 'https://media.test/fallback?token=private', size: 12 };

test('revocation releases a pending font lookup even if the source cannot cancel it', async () => {
  const owner = new AbortController();
  const pending = loadNativeFonts(owner.signal, {
    originalFile: false, encode, list: () => new Promise(() => {}),
    read: async () => assert.fail('Read after cancellation'),
    send: async () => assert.fail('Applied a stale font'),
  });
  owner.abort();
  await pending;
});

test('native subtitle fonts stream edition files before fallback fonts and never pass grants or names to the player', async () => {
  const bytes = Uint8Array.from({ length: 2 * block + 7 }, (_, i) => i % 251);
  for (const originalFile of [false, true]) {
    const calls: FontCommand[] = [], read: string[] = [];
    await loadNativeFonts(new AbortController().signal, {
      originalFile, encode, list: async () => [fallback, attachment, attachment, fallback],
      async read(url) {
        read.push(url);
        if (url === fallback.url) return new Response(bytes.slice(0, 12));
        return new Response(new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 7111) controller.enqueue(bytes.slice(i, i + 7111));
            controller.close();
          },
        }));
      },
      async send(command) { calls.push(command); return 0; },
    });
    assert.deepEqual(read, originalFile ? [fallback.url] : [attachment.url, fallback.url]);
    assert.doesNotMatch(JSON.stringify(calls), /private|subtitle\.ttc|media\.test/);
    assert.deepEqual(calls.pop(), { action: 'applyFonts' });
    const chunks = calls.filter(command => command.action === 'fontChunk');
    assert.equal(chunks.length, originalFile ? 1 : 4);
    assert.equal(chunks.at(-1)?.index, originalFile ? 0 : 1);
    assert.equal(chunks.at(-1)?.data, encode(bytes.subarray(0, 12)));
    if (!originalFile) {
      assert.deepEqual(chunks.slice(0, 3).map(row => [row.offset, row.complete]), [[0, false], [block, false], [2 * block, true]]);
      assert.deepEqual(Buffer.concat(chunks.slice(0, 3).map(row => Buffer.from(row.data, 'base64'))), Buffer.from(bytes));
    }
  }
});

test('incomplete files, range replies and excessive lengths cannot publish a native font directory', async () => {
  const calls: FontCommand[] = [];
  let fetched = 0;
  await loadNativeFonts(new AbortController().signal, {
    originalFile: false, encode,
    list: async () => [attachment, fallback, { ...attachment, url: 'https://media.test/large' },
      { url: 'https://media.test/over-budget', size: 64 * 1024 * 1024 }],
    async read(url) {
      fetched++;
      if (url === attachment.url) return new Response(new Uint8Array(block + 1), { headers: { 'Content-Length': String(block + 2) } });
      if (url === fallback.url) return new Response(new Uint8Array(12), { status: 206 });
      return new Response(new Uint8Array(1), { headers: { 'Content-Length': '67108865' } });
    },
    async send(command) { calls.push(command); return 0; },
  });
  assert.equal(fetched, 3);
  assert.deepEqual(calls.map(command => command.action), ['fontChunk', 'discardFonts']);
  assert.ok(calls[0]?.action === 'fontChunk' && !calls[0].complete);
});

test('closing after an edition font cancels the pending fallback body and discards the entire transfer', async () => {
  const owner = new AbortController();
  const calls: FontCommand[] = [];
  let cancelled = false;
  await loadNativeFonts(owner.signal, {
    originalFile: false, encode, list: async () => [attachment, fallback],
    async read(url) {
      if (url === attachment.url) return new Response(new Uint8Array(16));
      return new Response(new ReadableStream({
        pull() { owner.abort(); },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }));
    },
    async send(command) { calls.push(command); return 0; },
  });
  assert.ok(cancelled);
  assert.deepEqual(calls.map(command => command.action), ['fontChunk', 'discardFonts']);
});

test('a rejected font leaves the next file eligible within the 64 request budget', async () => {
  const calls: FontCommand[] = [];
  await loadNativeFonts(new AbortController().signal, {
    originalFile: false, encode, list: async () => Array.from({ length: 70 }, (_, i) => ({ ...attachment, url: attachment.url + i })),
    read: async () => new Response(new Uint8Array(12)),
    async send(command) {
      calls.push(command);
      if (command.action === 'fontChunk' && !command.index) throw Error('Invalid subtitle font');
      return 0;
    },
  });
  assert.equal(calls.length, 65);
  assert.deepEqual(calls.at(-1), { action: 'applyFonts' });
});
