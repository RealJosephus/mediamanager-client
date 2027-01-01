import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { videoPlan, resolveVideoStep } from '../../packages/app-state/src/video.ts';
import { downloadableEdition, followsDownload, planDownloads } from '../../packages/app-state/src/offline-editions.ts';
import { openDownloadBody, writeDownloadBody } from '../../packages/host-core/src/offline-transfer.ts';

const title = 'Harbour Crossing';

export async function makeMovieParts(root) {
  const name = title + ' (2026)', folder = join(root, name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'movie.nfo'), '<movie><title>' + title + '</title><year>2026</year><lockdata>true</lockdata></movie>');
  const paths = [];
  for (const [index, color] of ['red', 'green'].entries()) {
    const path = join(folder, name + ' cd' + (index + 1) + '.mp4');
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=96x64:r=1',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', String(600 + index * 60), '-c:v', 'libx264',
      '-profile:v', 'baseline', '-threads', '1', '-c:a', 'aac', '-b:a', '16k', '-movflags', '+faststart', path]);
    paths.push(path);
  }
  return paths;
}

async function until(description, read) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= deadline) assert.fail('Timed out waiting for ' + description);
    await delay(350);
  }
}

// Compare the entire original, but keep binary payloads out of test diagnostics.
async function verifyPartDownload(t, open, original, part) {
  const empty = { bytes: 0, total: null, validator: null };
  const compare = (data, offset) => {
    const end = offset + data.byteLength;
    assert.ok(end <= original.length && original.subarray(offset, end).equals(data),
      'Original bytes differ in part ' + part + ' at [' + offset + ', ' + end + ')');
    return end;
  };
  const finish = async (body, checkpoint) => {
    let offset = checkpoint.bytes;
    const replacement = await writeDownloadBody(body, checkpoint, t.signal, async data => {
      offset = compare(data, offset);
    });
    assert.equal(replacement, undefined);
    assert.equal(offset, original.length);
  };
  const full = await openDownloadBody(open, empty, t.signal);
  await finish(full, { ...empty, total: full.total });

  const pause = new AbortController();
  const signal = AbortSignal.any([t.signal, pause.signal]);
  const first = await openDownloadBody(open, empty, signal);
  const checkpoint = { bytes: 0, total: first.total, validator: first.validator, modified: first.modified };
  await assert.rejects(writeDownloadBody(first, checkpoint, signal, async block => {
    checkpoint.bytes = compare(block, 0);
    pause.abort();
  }, 16384), { name: 'AbortError' });
  assert.ok(pause.signal.aborted && checkpoint.bytes > 0 && checkpoint.bytes < original.length);
  assert.equal(first.body.locked, false);
  const requests = [];
  const resumed = await openDownloadBody(request => {
    requests.push(request.resume?.offset ?? 0);
    if (request.resume) assert.ok(request.resume.validator === checkpoint.validator);
    return open(request);
  }, checkpoint, t.signal);
  assert.equal(requests[0], checkpoint.validator ? checkpoint.bytes : 0);
  if (resumed.append) assert.ok(checkpoint.validator && resumed.total === original.length);
  await finish(resumed, { ...checkpoint, bytes: resumed.append ? checkpoint.bytes : 0, total: resumed.total });
  t.diagnostic(JSON.stringify({ part, originalBytes: original.length, interruptedAt: checkpoint.bytes,
    validatedResume: resumed.append, requests: requests.length }));
}

export async function verifyMovieParts(t, source, paths, types, origin, readItem, readStack) {
  const slotId = 'viewer';
  const client = {
    async details(id, version, slot) {
      assert.equal(slot, slotId);
      return { ...await source.details(id, version), slotId };
    },
    videoExtras(slot, id, kind, offset) {
      assert.equal(slot, slotId);
      assert.equal(kind, 'parts');
      return source.videoExtras(id, kind, offset);
    },
  };
  console.info('Looking up the scanned two-part movie');
  const card = await until('the scanned movie', async () =>
    (await source.browseMovies(title, 0)).entries.find(item => item.title === title));
  const stack = await readStack?.(card.id);
  const order = stack ? stack.map(entry => entry.index) : [0, 1];
  assert.deepEqual([...order].sort(), [0, 1], 'The catalog must list both distinct fixture files exactly once');
  t.diagnostic(JSON.stringify({ catalogDiscs: order.map(index => index + 1) }));
  const main = await client.details(card.id, undefined, slotId);
  const plan = await videoPlan(client, main, 0, false);
  assert.deepEqual(plan.map(step => step.role), ['main', 'part']);
  assert.notEqual(plan[0].id, plan[1].id);
  if (stack) assert.deepEqual(plan.map(step => step.id), stack.map(entry => entry.id));
  await t.test('both offline files are authorized originals in the selected order', async child => {
    const selection = downloadableEdition(main);
    assert.ok(selection);
    const files = await planDownloads(client, selection, () => !child.signal.aborted);
    assert.deepEqual(files.map(item => item.itemId), plan.map(step => step.id));
    assert.ok(followsDownload(files[0], files[1]));
    for (const [index, item] of files.entries()) {
      console.info('Checking the original and interrupted download for part', index + 1);
      const mediaSourceId = item.mediaSourceId ?? item.versionId;
      const { url } = await source.downloadSource(item.itemId, item.versionId, mediaSourceId);
      assert.equal(new URL(url).origin, origin);
      await verifyPartDownload(child, request => source.openDownload(item.itemId, item.versionId, { ...request, mediaSourceId }),
        await readFile(paths[order[index]]), index + 1);
    }
  });
  const open = async (item, index, position) => {
    const stream = await source.prepare(item.id, position, types, false, { mediaSourceId: item.versionId });
    let stop = position;
    try {
      assert.equal(stream.playMethod, 'DirectPlay');
      assert.equal(stream.mediaSourceId, item.versionId);
      assert.equal(new URL(stream.url).origin, origin);
      const bytes = await readFile(paths[order[index]]);
      const start = position ? bytes.length - 2048 : 0;
      const response = await fetch(stream.url, { headers: { Range: 'bytes=' + start + '-' + (start + 2047) }, redirect: 'error' });
      assert.equal(response.status, 206);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(start, start + 2048));
      await source.update(stream.id, 'start', position, false, undefined, false, item.duration);
      await source.update(stream.id, 'progress', position + 40, false, undefined, false, item.duration);
      stop = index === 1 && position === 0 ? 157 : item.duration;
    } finally {
      await source.update(stream.id, 'stop', stop, true);
    }
  };
  for (const [index, step] of plan.entries()) {
    const item = await resolveVideoStep(client, main, step);
    const expected = 600 + order[index] * 60;
    if (!(Math.abs(item.duration - expected) < 1) && readItem) {
      const row = await readItem(item.id);
      t.diagnostic(JSON.stringify({ index, ticks: row.RunTimeTicks, parts: row.PartCount,
        sources: row.MediaSources?.map(media => ({ selected: media.Id === item.versionId,
          ticks: media.RunTimeTicks, parts: media.PartCount, size: media.Size, protocol: media.Protocol,
          container: media.Container, streams: media.MediaStreams?.length, canPlay: media.SupportsDirectPlay })) }));
    }
    assert.ok(Math.abs(item.duration - expected) < 1, 'Expected part ' + (index + 1) + ' to last ' + expected + 's, got ' + item.duration);
    await open(item, index, step.position);
  }
  const next = await until('independent resume on the second file', async () => {
    const item = await source.details(plan[1].id);
    return item.position === 157 && item;
  });
  const first = await source.details(main.id);
  assert.equal(first.position, 0);
  assert.equal(first.played, true);
  await open(next, 1, next.position);
  await until('completion of the second file', async () => {
    const item = await source.details(next.id);
    return item.position === 0 && item.played;
  });
  t.diagnostic('Verified both scanned files and reopened the second file from its own saved position.');
}
