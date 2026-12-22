import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export const subtitleSample = '1\r\n00:00:01,000 --> 00:00:04,000\r\nAt the observatory\r\n\r\n';

export async function verifySubtitles(t, account, kind, id, read, request) {
  const item = await read();
  const sources = item.MediaSources;
  assert.equal(sources.length, 1);
  const sourceId = sources[0].Id;
  t.diagnostic(JSON.stringify({ kind, sourceId, id, fields: Object.keys(sources[0]).sort() }));
  const main = await account.loadAdminState('metadata:' + id, 'form');
  const link = main.pages.find(page => page.value === 'metadata:subtitles:' + id);
  assert.ok(link);
  const open = async () => {
    const view = await account.loadAdminState(link.value, 'form');
    assert.ok(validateUiSchema(view.schema).valid);
    assert.ok(!item.Path || !JSON.stringify(view).includes(item.Path));
    return view;
  };
  const tracks = async count => {
    const deadline = Date.now() + 60_000;
    do {
      const current = (await read()).MediaSources.find(source => source.Id === sourceId);
      assert.ok(current);
      const rows = current.MediaStreams.filter(track => track.Type === 'Subtitle' && track.IsExternal);
      if (rows.length === count) return rows;
      await delay(500);
    } while (Date.now() < deadline);
    assert.fail('Expected ' + count + ' external subtitle tracks after refresh');
  };
  const fields = state => state.schema.sections.flatMap(section => section.fields);
  const act = (state, action, values) => account.performAdminAction(action, values, state.baselineSnapshot);
  const search = await open();
  const languages = fields(search).find(field => field.id === 'queryLanguage').options;
  assert.ok(languages.some(option => option.value === 'eng'));
  assert.equal((await act(search, 'searchSubtitles', { queryLanguage: 'eng', exactMatch: true })).outcome, 'completed');
  const result = await open();
  assert.ok(fields(result).some(field => field.id === 'emptyResults'));
  assert.equal(result.values.exactMatch, true);
  if (kind === 'emby') {
    // Emby exposes remote downloads and removal. The real file was scanned
    // with the video so deletion can be exercised without an upload route.
    assert.ok(!fields(result).some(field => field.id === 'uploadSubtitle'));
  } else {
    await tracks(0);
    const upload = fields(result).find(field => field.id === 'uploadSubtitle');
    assert.equal(upload.attachment, 'file');
    assert.ok(upload.extensions.includes('srt'));
    assert.equal((await act(result, 'uploadSubtitle', {
      subtitleLanguage: 'eng', forced: true, hearingImpaired: true,
      uploadSubtitle: 'srt:' + Buffer.from(subtitleSample).toString('base64'),
    })).outcome, 'completed');
  }
  const [track] = await tracks(1);
  t.diagnostic(JSON.stringify({ index: track.Index, language: track.Language, forced: track.IsForced,
    hearingImpaired: track.IsHearingImpaired, codec: track.Codec }));
  assert.equal(track.Language, 'eng');
  if (kind !== 'emby') {
    assert.equal(track.IsForced, true);
    assert.equal(track.IsHearingImpaired, true);
  }
  const stream = await request('Videos/' + id + '/' + sourceId + '/Subtitles/' + track.Index + '/Stream.srt');
  assert.match(await stream.text(), /At the observatory/);
  const after = await open();
  const remove = 'removeTrack' + track.Index;
  assert.ok(fields(after).some(field => field.id === remove));
  assert.equal((await act(after, remove, {})).outcome, 'completed');
  await tracks(0);
  assert.ok(fields(await open()).some(field => field.id === 'emptyTracks'));
}
