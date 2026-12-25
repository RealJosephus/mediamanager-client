import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

for (const kind of ['jellyfin', 'mediamanager', 'emby']) {
  test(kind + ' identification keeps remote matches private and validates both the item and the chosen result', async () => {
    const linked = kind === 'emby', manager = kind === 'mediamanager';
    const user = linked ? '15' : '1'.repeat(32), id = linked ? '9223372036854775807' : '2'.repeat(32);
    const page = 'metadata:identify:' + id;
    const owner = { Id: user, Policy: { IsAdministrator: true } };
    const movie = { Id: id, Type: 'Movie', Name: 'Arrival', Path: '/private/movie.mkv', Overview: 'The train arrives.' };
    const rows = Array.from({ length: 10 }, (_, index) => ({
      Name: 'Journey ' + index, ProductionYear: 2020, SearchProviderName: 'Catalog',
      ImageUrl: 'https://images.example.org/preview-' + index + '.jpg', Overview: 'An evening journey',
      ProviderIds: { Tmdb: String(index + 1) }, Artists: [{ Name: 'Orchestra' }], Extra: { vendor: 'private-value' },
    }));
    const searches: string[] = [], writes: unknown[] = [];
    const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
      if (path === 'Users/' + user) return Response.json(owner);
      if (path === 'Users/' + user + '/Items/' + id) return Response.json(movie);
      if (path === 'Items/' + id + '/ExternalIdInfos') return Response.json([
        { Key: 'Tmdb', Name: 'Catalog' }, { Key: 'TMDB', Name: 'Catalog', Type: linked ? 6 : 'Movie' },
      ]);
      if (path === 'Items/' + id + '/MetadataEditor') return Response.json({}, { headers: { ETag: '"candidate-etag-0198"' } });
      assert.equal(init?.method, 'POST');
      if (path === 'Items/RemoteSearch/Movie') {
        searches.push(String(init?.body));
        return Response.json(rows);
      }
      assert.equal(new Headers(init?.headers).get('if-match'), manager ? '"candidate-etag-0198"' : null);
      writes.push([path, JSON.parse(String(init?.body))]);
      return new Response(null, { status: 204 });
    };
    const editor = adminOperations(request, 'https://library.invalid', { currentUser: user, metadataFormat: linked ? 'linked' : 'item',
      reviewConfiguration: manager ? configurationEditor(request) : undefined });
    async function open() {
      const state = await editor.loadAdminState(page);
      assert.ok(validateUiSchema(state.schema).valid);
      assert.doesNotMatch(JSON.stringify(state), /private|images\.example|candidate-etag-0198/);
      return { values: state.values, fields: state.schema.sections[0]!.fields,
        act: (action: string, values = state.values) => editor.performAdminAction(action, values, state.baselineSnapshot),
        preview: (field: string) => editor.readAdminImage(state.baselineSnapshot, field) };
    }
    const form = await open();
    assert.deepEqual(form.fields.filter(row => row.id === 'lookup:tmdb').map(row => row.label), ['Catalog · Movie']);
    const values = { lookupName: ' Journey ', lookupYear: 2020, 'lookup:tmdb': '' };
    await assert.rejects(form.act('findMetadata'), /invalid-setting/);
    await assert.rejects(form.act('findMetadata', { ...values, 'lookup:tmdb': 'bad' }), /invalid-setting/);
    await assert.rejects(form.act('findMetadata', { ...values, key: 'secret' }), /invalid-setting/);
    assert.equal(searches.length, 0);
    await form.act('findMetadata', values);
    assert.equal(searches.length, 1);
    assert.deepEqual(JSON.parse(searches[0]!).SearchInfo, { Name: 'Journey', Year: 2020, ProviderIds: {} });
    assert.ok(searches[0]!.includes('"ItemId":' + (linked ? id : JSON.stringify(id))));
    const matches = await open();
    await assert.rejects(matches.act('selectMatch9'), /forbidden/);
    await assert.rejects(matches.preview('poster9'), /forbidden/);
    assert.equal(await matches.preview('poster1'), rows[1]!.ImageUrl);
    await matches.act('nextMatches');
    const tail = await open();
    await assert.rejects(matches.preview('poster1'), /configuration-changed/);
    await tail.act('selectMatch9');
    const confirm = await open();
    assert.equal(confirm.values.replaceImages, true);
    assert.ok(confirm.fields.some(row => row.id === 'candidate9' && row.label?.includes('Orchestra')));
    rows[9]!.ProductionYear++;
    await assert.rejects(confirm.act('applyMatch'), /configuration-changed/);
    rows[9]!.ProductionYear--;
    movie.Overview = 'Changed by another editor';
    await assert.rejects(confirm.act('applyMatch'), /configuration-changed/);
    movie.Overview = 'The train arrives.';
    owner.Policy.IsAdministrator = false;
    await assert.rejects(confirm.act('applyMatch'), /forbidden/);
    owner.Policy.IsAdministrator = true;
    assert.deepEqual(writes, []);
    await confirm.act('returnToMatches');
    await (await open()).act('reviseLookup');
    const again = await open();
    assert.deepEqual(again.values, values);
    await again.act('findMetadata', { ...values, lookupName: '', 'lookup:tmdb': '10' });
    assert.deepEqual(JSON.parse(searches.at(-1)!).SearchInfo.ProviderIds, { Tmdb: '10' });
    await (await open()).act('nextMatches');
    await (await open()).act('selectMatch9');
    const fresh = await open();
    const chosen = rows[9];
    rows.reverse();
    await fresh.act('applyMatch', { replaceImages: false });
    await assert.rejects(fresh.act('applyMatch'), /configuration-changed/);
    assert.deepEqual(writes, [['Items/RemoteSearch/Apply/' + id + '?ReplaceAllImages=false', chosen]]);
    movie.Type = 'Episode';
    await assert.rejects(open(), /configuration-changed/);
  });
}
