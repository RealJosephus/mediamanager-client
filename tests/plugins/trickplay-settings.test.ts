import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const address = 'https://library.example/media/';

for (const conditional of [true, false]) test('preview settings merge only reviewed values into ' +
  (conditional ? 'a conditionally updated server document' : 'the latest upstream configuration'), async () => {
  let document = { ServerName: 'Home', CertificatePassword: 'server-private', TrickplayOptions: {
    EnableHwAcceleration: true, EnableHwEncoding: false, EnableKeyFrameOnlyExtraction: true, ScanBehavior: 'NonBlocking',
    ProcessPriority: 'BelowNormal', Interval: 10000, WidthResolutions: [320, 640], TileWidth: 10, TileHeight: 10, Qscale: 4,
    JpegQuality: 90, ProcessThreads: 1, Other: { Secret: 'encoder-private', Quality: 42 },
  } };
  let writes = 0, tag = '"one"';
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    assert.equal(path, 'System/Configuration');
    if (init?.method === 'POST') {
      assert.equal(new Headers(init.headers).get('If-Match'), conditional ? tag : null);
      assert.match(String(init.body), /"SlowResponseThresholdMs":9223372036854775807/);
      document = JSON.parse(String(init.body));
      writes++;
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ ...document, SlowResponseThresholdMs: 'exact' }).replace('"exact"', '9223372036854775807'),
      { headers: { ETag: tag } });
  };
  const session = adminOperations(request, address, conditional ? { reviewConfiguration: configurationEditor(request) } : {});
  const general = await session.loadAdminState('server');
  assert.ok(general.pages?.some(link => link.value === 'trickplay'));
  assert.doesNotMatch(JSON.stringify(general), /encoder-private|server-private|TrickplayOptions/);
  await assert.rejects(session.saveAdminState({ TrickplayOptions: '{}' }, general.baselineSnapshot), /forbidden/);
  const form = await session.loadAdminState('trickplay', undefined, 'zh-CN');
  assert.ok(validateUiSchema(form.schema).valid);
  assert.equal(form.schema.sections[0]?.title, '时间轴预览');
  assert.equal(form.editableFields?.length, 12);
  assert.doesNotMatch(JSON.stringify(form), /encoder-private|server-private|SlowResponseThresholdMs|rule-io/);
  assert.deepEqual(form.values.WidthResolutions, [{ width: '320' }, { width: '640' }]);
  const save = (changes: Record<string, unknown>) => session.saveAdminState(changes, form.baselineSnapshot);
  for (const changes of [{ WidthResolutions: [] }, { WidthResolutions: [{ width: '1' }] },
    { WidthResolutions: [{ width: '323' }, { width: '322' }] }, { WidthResolutions: [{ width: '640', extra: 'x' }] },
    { WidthResolutions: [{ width: '1e3' }] }, { WidthResolutions: [{ width: '2147483648' }] },
    { ProcessThreads: -1 }, { EnableHwAcceleration: 'false' }, { TileWidth: 1.01 }, { TileHeight: 0 },
    { ProcessPriority: 'RealTime' }, { ScanBehavior: 'Unknown' }, { Interval: 0 }, { Interval: 2147483648 },
    { JpegQuality: 101 }, { JpegQuality: 0 }, { Qscale: 1 }, { Qscale: 32 }]) {
    await assert.rejects(save(changes), /invalid-setting/);
  }
  await assert.rejects(save({ Other: '{}' }), /forbidden/);
  document.TrickplayOptions.TileHeight = 3;
  await assert.rejects(save({ TileHeight: 12, Interval: 2000 }), /configuration-changed/);
  assert.equal(writes, 0);
  assert.equal(document.TrickplayOptions.Interval, 10000);
  document.ServerName = 'Updated';
  document.TrickplayOptions.Other.Quality = 77;
  tag = '"two"';
  const updated = { WidthResolutions: [{ width: '640' }, { width: '480' }], TileWidth: 8, EnableHwEncoding: true,
    ScanBehavior: 'Blocking', ProcessPriority: 'Idle', ProcessThreads: 0, Qscale: 2, JpegQuality: 100, Interval: 5000 };
  const saved = await save(updated);
  assert.deepEqual(saved.values, { ...form.values, ...updated, TileHeight: 3 });
  assert.deepEqual(document.TrickplayOptions.WidthResolutions, [640, 480]);
  assert.deepEqual(document.TrickplayOptions.Other, { Secret: 'encoder-private', Quality: 77 });
  assert.equal(document.ServerName, 'Updated');
  assert.equal(document.CertificatePassword, 'server-private');
  await assert.rejects(save({ Interval: 3000 }), /configuration-changed/);
  assert.equal(writes, 1);
});

test('a provider without preview settings has no preview editor, and unknown fields stay on the source', async () => {
  let record: Record<string, unknown> = { ServerName: 'Older' };
  const session = adminOperations(async (_path, init) => {
    if (init?.method === 'POST') record = JSON.parse(String(init.body));
    return Response.json(record);
  }, address);
  const general = await session.loadAdminState('server');
  assert.equal(general.pages?.find(link => link.value === 'trickplay'), undefined);
  await assert.rejects(session.loadAdminState('trickplay'), /unsupported/);
  record.TrickplayOptions = { WidthResolutions: [320], Interval: 7500, ScanBehavior: 'NewMode', OtherToken: 'private' };
  const view = await session.loadAdminState('trickplay');
  assert.doesNotMatch(JSON.stringify(view), /private|NewMode|EnableHwEncoding/);
  const updated = await session.saveAdminState({ Interval: 10000 }, view.baselineSnapshot);
  assert.equal(updated.values.Interval, 10000);
  assert.deepEqual(record.TrickplayOptions, { WidthResolutions: [320], Interval: 10000, ScanBehavior: 'NewMode', OtherToken: 'private' });
});
