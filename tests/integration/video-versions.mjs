import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openDownloadBody, writeDownloadBody } from '../../packages/host-core/src/offline-transfer.ts';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

async function rejectStaleEdition(t, account, itemId, key, mediaSourceId) {
  await assert.rejects(account.downloadSource(itemId, key, mediaSourceId), /forbidden/);
  await assert.rejects(account.openDownload(itemId, key, {
    mediaSourceId, signal: t.signal, resume: { offset: 2048, validator: '"previous"' },
  }), /forbidden/);
}

export async function verifyUpstreamOriginals(t, account, { itemId, sourceIds }, paths, origin) {
  const keys = new Set();
  for (const [index, id] of sourceIds.entries()) {
    const movie = await account.details(itemId, id);
    const version = movie.versions.find(row => row.id === id);
    assert.equal(version?.downloadable, true, 'Expected a downloadable ' + version?.container + ' edition');
    const key = version.downloadId ?? id;
    assert.equal(keys.has(key), false);
    keys.add(key);
    await rejectStaleEdition(t, account, itemId, key, sourceIds[1 - index]);
    const grant = await account.downloadSource(itemId, key, id);
    const address = new URL(grant.url);
    assert.equal(address.origin, origin);
    assert.match(address.pathname, /\/Items\/[^/]+\/Download$/);
    assert.ok([...address.searchParams.keys()].every(name => name === 'mediaSourceId'));
    const expected = await readFile(paths[index]);
    const direct = await fetch(address, { headers: grant.headers, signal: t.signal, redirect: 'error' });
    assert.equal(direct.status, 200);
    assert.deepEqual(Buffer.from(await direct.arrayBuffer()), expected);
    const open = request => account.openDownload(itemId, key, { ...request, mediaSourceId: id });
    const first = await openDownloadBody(open, { bytes: 0, total: null, validator: null }, t.signal);
    const prefix = Buffer.from(await new Response(first.body).arrayBuffer()).subarray(0, 2048);
    assert.deepEqual(prefix, expected.subarray(0, 2048));
    const checkpoint = { bytes: prefix.length, total: first.total, validator: first.validator };
    const resumed = await openDownloadBody(open, checkpoint, t.signal);
    const chunks = resumed.append ? [prefix] : [];
    if (!resumed.append) checkpoint.bytes = 0;
    assert.equal(await writeDownloadBody(resumed, checkpoint, t.signal, async data => {
      chunks.push(Buffer.from(data));
    }), undefined);
    assert.deepEqual(Buffer.concat(chunks), expected);
    t.diagnostic(JSON.stringify({ container: version.container, bytes: expected.length, validatedResume: resumed.append }));
  }
}

export async function verifyOriginals(t, account, { itemId, sourceIds }, paths, setDownloadsAllowed) {
  const files = await Promise.all(paths.map(file => readFile(file)));
  assert.equal(files.length, sourceIds.length);
  const originals = [];
  for (const [index, id] of sourceIds.entries()) {
    const movie = await account.details(itemId, id);
    const version = movie.versions.find(row => row.id === id);
    assert.equal(version?.downloadable, true);
    const key = version.downloadId ?? id;
    await rejectStaleEdition(t, account, itemId, key, sourceIds[1 - index]);
    const { url, headers } = await account.downloadSource(itemId, key, id);
    const start = await fetch(url, { signal: t.signal, headers: { ...headers, Range: 'bytes=0-2047' } });
    assert.equal(start.status, 206);
    assert.equal(start.headers.get('Content-Range'), 'bytes 0-2047/' + files[index].length);
    const validator = start.headers.get('ETag');
    assert.match(validator, /^"[^"]+"$/);
    const modified = start.headers.get('Last-Modified');
    const head = await fetch(url, { method: 'HEAD', signal: t.signal,
      headers: { ...headers, Range: 'bytes=0-2047', 'If-Range': validator } });
    assert.equal(head.status, 206);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.match(head.headers.get('Content-Disposition'), /^attachment; filename=/iu);
    assert.equal(head.headers.get('Content-Length'), '2048');
    for (const field of ['Content-Range', 'ETag', 'Last-Modified', 'Content-Disposition', 'Content-Type']) {
      assert.equal(head.headers.get(field), start.headers.get(field), field);
    }
    for (const response of [head, start]) {
      assert.equal(response.headers.has('X-Stream-Strip-Mode'), false);
      assert.equal(response.headers.has('X-Stream-Stripped-Bytes'), false);
    }
    const prefix = Buffer.from(await start.arrayBuffer());
    assert.deepEqual(prefix, files[index].subarray(0, 2048));
    originals.push({ key, validator, modified, prefix, mediaSourceId: id, url, headers });
  }
  assert.notEqual(originals[0].key, originals[1].key);
  await setDownloadsAllowed(false);
  try {
    for (const { key, mediaSourceId, url, headers, validator } of originals) {
      await rejectStaleEdition(t, account, itemId, key, mediaSourceId);
      const denied = await fetch(url, { method: 'HEAD', signal: t.signal,
        headers: { ...headers, Range: 'bytes=2048-', 'If-Range': validator } });
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.has('Content-Range'), false);
      assert.equal(denied.headers.has('Content-Disposition'), false);
    }
  } finally { await setDownloadsAllowed(true); }
  for (const [index, { key, validator, modified, prefix, mediaSourceId }] of originals.entries()) {
    const open = request => account.openDownload(itemId, key, { ...request, mediaSourceId });
    const checkpoint = { bytes: prefix.length, total: files[index].length, validator, modified };
    const resumed = await openDownloadBody(open, checkpoint, t.signal);
    assert.ok(resumed.append);
    const chunks = [prefix];
    assert.equal(await writeDownloadBody(resumed, checkpoint, t.signal, async data => {
      chunks.push(Buffer.from(data));
    }), undefined);
    assert.deepEqual(Buffer.concat(chunks), files[index]);
    const changed = await openDownloadBody(open, { ...checkpoint, validator: '"stale"' }, t.signal);
    assert.ok(!changed.append);
    assert.deepEqual(Buffer.from(await new Response(changed.body).arrayBuffer()), files[index]);
  }
}

export async function verifyVersions(t, account, first, title, inspect, verifyPlayback) {
  const second = (await account.browseMovies(title, 0)).entries.find(row => row.title === title)?.id;
  assert.ok(second && second !== first);
  const ids = [first, second];
  const open = async id => {
    const page = 'metadata:versions:' + id;
    const state = await account.loadAdminState(page, 'form');
    assert.ok(validateUiSchema(state.schema).valid);
    const fields = state.schema.sections.flatMap(section => section.fields);
    return {
      fields, values: state.values,
      act: async (name, values = state.values) => {
        assert.ok(fields.some(field => field.id === name), name);
        const result = await account.performAdminAction(name, values, state.baselineSnapshot);
        assert.equal(result.outcome, 'completed');
      },
    };
  };
  const editor = await account.loadAdminState('metadata:' + first, 'form');
  assert.ok(editor.pages.some(row => row.value === 'metadata:versions:' + first));
  const sources = async id => {
    const item = await inspect(id);
    return item.MediaSources.map(row => ({ id: row.Id, type: row.Type, container: row.Container }));
  };
  const original = await Promise.all(ids.map(sources));
  assert.deepEqual(original.map(row => row.length), [1, 1]);
  await (await open(first)).act('findVersions', { versionTitle: title });
  const result = await open(first);
  const hit = result.fields.filter(row => row.kind === 'switch' && row.label.includes(title));
  assert.equal(hit.length, 1);
  await result.act('reviewVersions', { ...result.values, [hit[0].id]: true });
  const review = await open(first);
  assert.equal(review.fields.filter(row => row.kind === 'status-card').length, 2);
  await review.act('mergeVersions');
  const grouped = (await account.browseMovies('', 0)).entries.filter(entry => ids.includes(entry.id));
  t.diagnostic(JSON.stringify({ visible: grouped.map(row => row.title) }));
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].canDownload, true, 'A merged movie must still offer its available original files');
  const primary = grouped[0].id;
  const versions = await sources(primary);
  t.diagnostic(JSON.stringify({ types: versions.map(row => row.type) }));
  assert.equal(versions.length, 2);
  assert.deepEqual(versions.map(row => row.container).sort(), original.flat().map(row => row.container).sort());
  for (const version of versions) {
    const detail = await account.details(primary, version.id);
    assert.equal(detail.versions.length, 2);
    assert.equal(detail.versionId, version.id);
  }
  const alternate = original[1 - ids.indexOf(primary)][0].id;
  const saved = (await account.details(primary, alternate)).versions.find(row => row.id === alternate);
  assert.ok(saved?.downloadable);
  const key = saved.downloadId ?? alternate;
  try {
    await account.downloadSource(primary, key, alternate);
    await verifyPlayback?.({ itemId: primary, sourceIds: original.map(([source]) => source.id) });
  } finally { await (await open(primary)).act('splitVersions'); }
  assert.deepEqual((await account.browseMovies('', 0)).entries.filter(entry => ids.includes(entry.id)).map(row => row.id).sort(), ids.slice().sort());
  assert.deepEqual(await Promise.all(ids.map(sources)), original);
  await rejectStaleEdition(t, account, primary, key, alternate);
}
