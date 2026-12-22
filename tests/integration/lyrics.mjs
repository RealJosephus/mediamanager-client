import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

async function installLyrics(t, { runtime, root }) {
  const name = 'concert-lyrics', directory = join(root, name);
  await mkdir(directory);
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name, version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
    mediamanager: { id: name, name: 'Concert Lyrics', entry: 'index.js' },
  }));
  await writeFile(join(directory, 'index.js'), [
    'export async function activate(context) {',
    '  const song = () => ({ format: "lrc", bytes: new TextEncoder().encode("[00:01.25]Concert opening\\n[00:03.50]The last train\\n") });',
    '  await context.register("lyric", { name: "Concert Lyrics",',
    '    async search(input, { signal }) {',
    '      signal.throwIfAborted();',
    '      if (input.isAutomated || input.songName !== "Clock change") return [];',
    '      return [{ id: "evening", providerName: "Concert Lyrics", metadata: { IsSynced: true, Title: input.songName }, lyrics: song() }];',
    '    },',
    '    async getLyrics(id, { signal }) {',
    '      signal.throwIfAborted();',
    '      return id === "evening" ? song() : null;',
    '    },',
    '  });',
    '}',
  ].join('\n'));
  assert.equal((await runtime.plugins.install(directory)).status, 'active');
  t.after(() => runtime.plugins.uninstall(name));
}

export async function verifyLyrics(t, account, server) {
  const track = (await account.browseTracks('', 0)).entries.find(row => row.title === 'Clock change');
  assert.ok(track, 'scanned audio item');
  const id = track.id;
  assert.equal(track.metadataPage, 'metadata:' + id);
  const details = await account.loadAdminState(track.metadataPage, 'form');
  const page = details.pages.find(row => row.value === 'metadata:lyrics:' + id);
  assert.ok(page, 'a song links to lyric management');
  async function open() {
    const view = await account.loadAdminState(page.value, 'form');
    assert.ok(validateUiSchema(view.schema).valid);
    const fields = view.schema.sections.flatMap(section => section.fields);
    return {
      field: key => fields.find(row => row.id === key),
      async act(key, values = {}) {
        assert.ok(fields.some(row => row.id === key), key);
        const result = await account.performAdminAction(key, values, view.baselineSnapshot);
        assert.equal(result.outcome, 'completed');
      },
    };
  }
  async function waitForLyrics(expected) {
    const deadline = Date.now() + 60_000;
    do {
      const lines = (await account.lyrics(id)).filter(line => line.text.trim()).map(({ text, start }) => [text, start]);
      if (lines.length === expected.length || Date.now() >= deadline) return assert.deepEqual(lines, expected);
      await delay(500);
    } while (true);
  }
  async function remove() {
    await (await open()).act('deleteLyrics');
    await waitForLyrics([]);
    if (server) assert.deepEqual(await server.emby.lyrics(id), []);
    assert.equal((await open()).field('deleteLyrics'), undefined);
  }
  assert.deepEqual(await account.lyrics(id), []);
  await (await open()).act('searchLyrics');
  const empty = await open();
  assert.ok(empty.field('emptyMatches'));
  await empty.act('currentLyrics');
  const bytes = Buffer.from('[00:00.50]Evening begins\r\n[00:02.30]The train is here\r\n');
  await (await open()).act('uploadLyrics', { uploadLyrics: 'lrc:' + bytes.toString('base64') });
  await waitForLyrics([['Evening begins', 0.5], ['The train is here', 2.3]]);
  const uploaded = await open();
  assert.equal(uploaded.field('line0').label, '00:00.500');
  assert.equal(uploaded.field('line1').description, 'The train is here');
  if (server) {
    const alternate = await server.emby.lyrics(id);
    assert.deepEqual(alternate.map(({ text, start }) => [text, start]), [['Evening begins', 0.5], ['The train is here', 2.3]]);
    assert.equal(alternate[0].end, 2.3);
  }
  await remove();
  if (!server) return;
  const enhanced = Buffer.from('[00:01.00]<00:01.00>North <00:01.75>bound<00:02.30>\n');
  await (await open()).act('uploadLyrics', { uploadLyrics: 'elrc:' + enhanced.toString('base64') });
  await waitForLyrics([['North bound', 1]]);
  const [line] = await account.lyrics(id);
  assert.deepEqual(line.cues.map(({ start }) => start), [1, 1.75]);
  assert.match((await open()).field('line0').description, /00:01\.750–00:02\.300 bound/);
  assert.deepEqual((await server.emby.lyrics(id)).map(({ text, start }) => [text, start]), [['North bound', 1]]);
  await remove();
  await installLyrics(t, server);
  await (await open()).act('searchLyrics');
  const results = await open();
  assert.match(results.field('match0').label, /Concert Lyrics/);
  await results.act('previewLyrics0');
  const preview = await open();
  assert.equal(preview.field('line0').label, '00:01.250');
  assert.equal(preview.field('line1').description, 'The last train');
  assert.deepEqual(await account.lyrics(id), []);
  await preview.act('downloadLyrics');
  await waitForLyrics([['Concert opening', 1.25], ['The last train', 3.5]]);
  await remove();
  await server.runtime.plugins.setEnabled('concert-lyrics', false);
  await (await open()).act('searchLyrics');
  assert.ok((await open()).field('emptyMatches'));
}
