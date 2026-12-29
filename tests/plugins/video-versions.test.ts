import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

for (const kind of ['jellyfin', 'mediamanager', 'emby']) {
  test(kind + ' version selection survives paging and binds writes to every reviewed edition', async () => {
    const linked = kind === 'emby', manager = kind === 'mediamanager';
    const id = (n: number) => linked ? String(n) : String(n).padStart(32, '0');
    const user = id(200), policy = { IsAdministrator: true };
    const rows = Array.from({ length: 14 }, (_, index) => {
      const Id = id(index + 1);
      const source = { Id: linked ? 'mediasource_' + Id : Id, ItemId: Id, Name: '1080p', Path: '/private/' + Id,
        Container: 'mp4', Type: 'Default', MediaStreams: [{ Type: 'Video', Codec: 'h264', Height: 1080 }] };
      return { Id, Type: 'Movie', Name: 'Cinema ' + (index + 1), ProductionYear: 2019, MediaSources: [source] };
    });
    const main = rows[0]!, other = rows[1]!, last = rows.at(-1)!;
    const writes: unknown[] = [];
    let conflict = false;
    const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
      const options = new Headers(init?.headers);
      if (path === 'Users/' + user) return Response.json({ Id: user, Policy: policy });
      if (path.startsWith('Users/' + user + '/Items?')) {
        const query = new URLSearchParams(path.split('?')[1]);
        assert.equal(query.get(linked ? 'GroupItemsIntoCollections' : 'CollapseBoxSetItems'), 'false');
        assert.equal(query.has(linked ? 'CollapseBoxSetItems' : 'GroupItemsIntoCollections'), false);
        assert.equal(query.get('SearchTerm'), 'Cinema');
        assert.equal(query.get('IncludeItemTypes'), 'Movie');
        const start = Number(query.get('StartIndex'));
        const page = rows.slice(start, start + Number(query.get('Limit')));
        return Response.json({ Items: page.map(row => linked && row === other ? { ...row, ProductionYear: undefined } : row),
          TotalRecordCount: rows.length });
      }
      for (const row of rows) {
        if (path === 'Users/' + user + '/Items/' + row.Id) return Response.json(row);
        if (path === 'Items/' + row.Id + '/MetadataEditor') {
          assert.ok(manager);
          return Response.json({}, { headers: { ETag: '"review-' + row.Id + '"' } });
        }
      }
      if (conflict) throw Object.assign(new Error('request'), { status: 412 });
      writes.push([path, init?.method, options.get('if-match')]);
      return new Response(null, { status: 204 });
    };
    const editor = adminOperations(request, 'https://library.invalid', { currentUser: user, metadataFormat: linked ? 'linked' : 'item',
      reviewConfiguration: manager ? configurationEditor(request) : undefined });
    const page = 'metadata:versions:' + main.Id;
    async function open() {
      const state = await editor.loadAdminState(page);
      assert.ok(validateUiSchema(state.schema).valid);
      assert.doesNotMatch(JSON.stringify(state), /private|review-|mediasource_/);
      return { values: state.values, fields: state.schema.sections[0]!.fields,
        act: (name: string, values = state.values) => editor.performAdminAction(name, values, state.baselineSnapshot) };
    }
    await assert.rejects(editor.loadAdminState(page + '/more'), /forbidden/);
    const start = await open();
    await assert.rejects(start.act('mergeVersions'), /forbidden/);
    await start.act('findVersions', { versionTitle: ' Cinema ' });
    const first = await open();
    assert.ok(!Object.hasOwn(first.values, 'pickVersion0'));
    await assert.rejects(first.act('reviewVersions'), /invalid-setting/);
    await assert.rejects(first.act('reviewVersions', { ...first.values, pickVersion42: true }), /invalid-setting/);
    await first.act('nextVersions', { ...first.values, pickVersion1: true });
    const second = await open();
    await second.act('previousVersions', { ...second.values, pickVersion1: true });
    const previous = await open();
    assert.equal(previous.values.pickVersion1, true);
    other.Name = 'Replacement';
    await assert.rejects(previous.act('reviewVersions'), /configuration-changed/);
    other.Name = 'Cinema 2';
    last.ProductionYear++;
    await assert.rejects(previous.act('reviewVersions'), /configuration-changed/);
    last.ProductionYear--;
    await previous.act('reviewVersions');
    const review = await open();
    assert.deepEqual(review.fields.filter(field => field.kind === 'status-card').map(row => row.label),
      [main, other, last].map(row => row.Name + ' · 2019'));
    await review.act('backToVersions');
    await (await open()).act('reviewVersions');
    const final = await open();
    last.MediaSources[0]!.Path += '-changed';
    await assert.rejects(final.act('mergeVersions'), /configuration-changed/);
    last.MediaSources[0]!.Path = '/private/' + last.Id;
    policy.IsAdministrator = false;
    await assert.rejects(final.act('mergeVersions'), /forbidden/);
    policy.IsAdministrator = true;
    assert.equal(writes.length, 0);
    await final.act('mergeVersions');
    await assert.rejects(final.act('mergeVersions'), /configuration-changed/);
    main.MediaSources.push({ ...other.MediaSources[0]!, Type: 'Grouping' });
    const group = await open();
    await assert.rejects(group.act('findVersions'), /forbidden/);
    main.MediaSources.push({ ...last.MediaSources[0]!, Type: 'Grouping' });
    await assert.rejects(group.act('splitVersions'), /configuration-changed/);
    const stale = await open();
    conflict = true;
    await assert.rejects(stale.act('splitVersions'), /configuration-changed/);
    conflict = false;
    await assert.rejects(stale.act('splitVersions'), /configuration-changed/);
    await (await open()).act('splitVersions');
    const ids = [main.Id, other.Id, last.Id];
    assert.deepEqual(writes, [
      ['Videos/MergeVersions?Ids=' + ids.join(','), 'POST', manager ? ids.map(value => '"review-' + value + '"').join(', ') : null],
      ['Videos/' + main.Id + '/AlternateSources' + (linked ? '/Delete' : ''), linked ? 'POST' : 'DELETE', manager ? '"review-' + main.Id + '"' : null],
    ]);
  });
}
