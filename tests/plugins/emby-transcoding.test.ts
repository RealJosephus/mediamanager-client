import assert from 'node:assert/strict';
import test from 'node:test';
import { embyAdmin } from '../../packages/plugins/source-emby/admin.mjs';
import { isUiFieldVisible, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

function fixture() {
  const hardware = (Id: string, Name: string, Direction: string, MediaTypeName = 'H.264') =>
    ({ Id, Name, Direction, MediaTypeName, IsHardwareCodec: true });
  const control = {
    administrator: true, subscribed: true, premium: true, version: '4.10.1.0',
    lost: false, ignore: false, revision: 1, writes: 0, initializing: 0, checks: 0, licenseStatus: 200,
    devices: [
      hardware('private.one', 'One', 'Decoder'), hardware('private.two', 'Two', 'Decoder'),
      hardware('private.encoder', 'One', 'Encoder'), hardware('private.hevc', 'Three', 'Decoder', 'HEVC'),
      { ...hardware('private.x264', 'x264', 'Encoder'), IsHardwareCodec: false },
    ],
    defaults: [
      { CodecId: 'private.one', Priority: 20, IsEnabled: true },
      { CodecId: 'private.two', Priority: 70, IsEnabled: false },
      { CodecId: 'private.encoder', Priority: 35, IsEnabled: true },
    ],
    config: {
      HardwareAccelerationMode: 1, HardwareAccelerationType: 'old', TranscodingMaxWidth: 0,
      EnableOnTheFlyAttachmentExtraction: true, DownMixAudioBoost: 2, Secret: 'private.data',
      CodecConfigurations: [{ CodecId: 'private.absent', Priority: 5, IsEnabled: true, Private: 'keep' }],
    },
  };
  const page = embyAdmin(async (path, init) => {
    switch (path) {
      case 'Users/user': return Response.json({ Id: 'user', ServerId: 'server', Policy: { IsAdministrator: control.administrator } });
      case 'System/Info': return Response.json({ Id: 'server', Version: control.version, HardwareAccelerationRequiresPremiere: control.premium });
      case 'Encoding/ToneMapOptions':
        if (++control.checks <= control.initializing) throw Object.assign(Error('pending'), { status: 503 });
        return Response.json({});
      case 'Encoding/CodecInformation/Video': return Response.json(control.devices);
      case 'Encoding/CodecConfiguration/Defaults': return Response.json(control.defaults);
      case 'Plugins/SecurityInfo':
        if (control.licenseStatus !== 200) throw Object.assign(Error('license'), { status: control.licenseStatus });
        return Response.json({ IsMBSupporter: control.subscribed });
      case 'System/Configuration/encoding': {
        const ETag = '"' + control.revision + '"';
        if (init?.method !== 'POST') return Response.json(control.config, { headers: { ETag } });
        assert.equal(new Headers(init.headers).get('If-Match'), ETag);
        control.writes++;
        control.revision++;
        if (!control.ignore) control.config = JSON.parse(String(init.body));
        if (control.lost) throw Error('transport');
        return new Response(null, { status: 204 });
      }
      default: throw Error('Unexpected request ' + path);
    }
  }, 'user', 'server', 'zh-CN', 'https://server.example/emby/');
  return { page, control };
}

test('Emby encoding navigation follows advertised GenericUI pages after the codec API is retired', async () => {
  const owner = 'a'.repeat(32);
  const page = embyAdmin(async path => {
    if (path === 'Users/user') return Response.json({ Id: 'user', ServerId: 'server', Policy: { IsAdministrator: true } });
    if (path.startsWith('web/ConfigurationPages?')) return Response.json(['SubtitleProcessing', 'Transcoding', 'Other'].map(name =>
      ({ PluginId: owner, Name: name, Href: 'genericui?PageId=abc%3A' + name })));
    if (path === 'Encoding/FullToneMapOptions' || path === 'Encoding/CodecInformation/Video') throw Object.assign(Error('retired'), { status: 404 });
    if (path === 'System/Configuration/encoding') return Response.json({ HardwareAccelerationMode: 1, EnableThrottling: true, DownMixAudioBoost: 2 });
    throw Error('Unexpected request ' + path);
  }, 'user', 'server', 'en-US', 'https://server.example/emby/');
  await page.loadAdminState();
  const view = await page.loadAdminState('encoding');
  assert.deepEqual(view.pages?.map(option => option.value), ['ui:' + owner + ':abc:SubtitleProcessing', 'ui:' + owner + ':abc:Transcoding']);
  await assert.rejects(page.loadAdminState('encoding-video'), /forbidden/);
});

test('Emby waits for encoder initialization without granting access on a failed license check', async () => {
  const { control, page } = fixture();
  control.initializing = 1;
  control.licenseStatus = 503;
  const view = await page.loadAdminState('encoding-video');
  assert.equal(control.checks, 2);
  assert.equal(view.values.mode, 'auto');
  assert.deepEqual(view.editableFields, ['maxWidth', 'extractFonts']);
  await assert.rejects(page.saveAdminState({ mode: 'off' }, view.baselineSnapshot), /forbidden/);
  control.licenseStatus = 401;
  await assert.rejects(page.loadAdminState('encoding-video'), /license/);
  assert.equal(control.writes, 0);
});

test('Emby advanced encoder settings keep ordered groups, private identifiers and native priorities inside the source', async () => {
  const { page, control } = fixture();
  const base = await page.loadAdminState('encoding');
  assert.equal(base.pages?.find(row => row.value === 'encoding-video')?.label, '视频转码');
  const view = await page.loadAdminState('encoding-video');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(Object.keys(view.baselineSnapshot), ['revision']);
  assert.ok(!JSON.stringify(view).includes('private.'));
  const groups = view.schema.sections.flatMap(section => section.fields).filter(field => field.kind === 'record-list');
  assert.deepEqual(groups.map(field => field.label), ['H.264 解码器', 'H.264 编码器', 'HEVC 解码器']);
  assert.ok(groups.every(field => field.fixedRows && !isUiFieldVisible(field, view.values) && isUiFieldVisible(field, { mode: 'manual' })));
  const decoder = view.values['group.0'], encoder = view.values['group.1'];
  assert.ok(Array.isArray(decoder) && Array.isArray(encoder));
  assert.deepEqual(decoder.map(row => [row.name, row.enabled]), [['Two', 'no'], ['One', 'yes']]);
  const apply = (changes: Record<string, unknown>) => page.saveAdminState(changes, view.baselineSnapshot);
  await assert.rejects(apply({ 'group.0': decoder }), /forbidden/);
  await assert.rejects(apply({ CodecConfigurations: [] }), /forbidden/);
  for (const bad of [[], [decoder[0], decoder[0]], [decoder[0], encoder[0]], [{ ...decoder[0], name: 'One' }, decoder[1]],
    [decoder[0], { ...decoder[1], enabled: 'true' }]]) {
    await assert.rejects(apply({ mode: 'manual', 'group.0': bad }), /invalid-setting/);
  }
  await assert.rejects(apply({ maxWidth: '4096' }), /invalid-setting/);
  assert.equal(control.writes, 0);
  control.config.DownMixAudioBoost = 1.5;
  control.revision++;
  const after = await apply({ mode: 'manual', maxWidth: '1280', extractFonts: false,
    'group.0': [decoder[1], { ...decoder[0], enabled: 'yes' }], 'group.1': [{ ...encoder[0], enabled: 'no' }] });
  assert.equal(control.writes, 1);
  assert.equal(after.values.mode, 'manual');
  assert.equal(control.config.DownMixAudioBoost, 1.5);
  assert.equal(control.config.TranscodingMaxWidth, 1280);
  assert.equal(control.config.EnableOnTheFlyAttachmentExtraction, false);
  assert.equal(control.config.HardwareAccelerationType, null);
  assert.equal(control.config.Secret, 'private.data');
  assert.deepEqual(control.config.CodecConfigurations, [
    { CodecId: 'private.one', Priority: 100, IsEnabled: true },
    { CodecId: 'private.two', Priority: 99, IsEnabled: true },
    { CodecId: 'private.encoder', Priority: 35, IsEnabled: false },
    { CodecId: 'private.hevc', Priority: 0, IsEnabled: false },
    { CodecId: 'private.absent', Priority: 5, IsEnabled: true, Private: 'keep' },
  ]);
  await assert.rejects(apply({ mode: 'off' }), /configuration-changed/);
  const automatic = await page.saveAdminState({ mode: 'auto' }, after.baselineSnapshot);
  assert.deepEqual(control.config.CodecConfigurations, []);
  assert.equal(automatic.values.mode, 'auto');
  assert.deepEqual(automatic.values['group.0'], decoder);
});

test('Emby hardware controls recheck entitlements, versions, device assignments and write outcomes', async () => {
  const { control, page } = fixture();
  const load = () => page.loadAdminState('encoding-video');
  const initial = await load();
  const edit = () => page.saveAdminState({ mode: 'manual' }, initial.baselineSnapshot);
  control.administrator = false;
  await assert.rejects(edit(), /forbidden/);
  control.administrator = true;
  control.subscribed = false;
  await assert.rejects(edit(), /forbidden/);
  control.subscribed = true;
  control.devices[0]!.Id = 'private.new';
  await assert.rejects(edit(), /configuration-changed/);
  control.devices[0]!.Id = 'private.one';
  control.defaults[0]!.Priority++;
  await assert.rejects(edit(), /configuration-changed/);
  control.subscribed = false;
  const locked = await load();
  assert.deepEqual(locked.editableFields, ['maxWidth', 'extractFonts']);
  await assert.rejects(page.saveAdminState({ mode: 'off' }, locked.baselineSnapshot), /forbidden/);
  control.config.TranscodingMaxWidth = 720;
  await assert.rejects(page.saveAdminState({ maxWidth: '1920' }, locked.baselineSnapshot), /configuration-changed/);
  assert.equal(control.writes, 0);
  control.version = '4.9.0.39';
  assert.deepEqual((await load()).editableFields, ['maxWidth']);
  control.version = '4.9.0.38';
  control.premium = false;
  control.devices = [];
  const empty = await load();
  assert.deepEqual(empty.editableFields, ['mode']);
  await assert.rejects(page.saveAdminState({ mode: 'manual' }, empty.baselineSnapshot), /invalid-setting/);
  control.lost = true;
  const disable = () => page.saveAdminState({ mode: 'off' }, empty.baselineSnapshot);
  await assert.rejects(disable(), /transport/);
  await assert.rejects(disable(), /configuration-changed/);
  assert.equal(control.writes, 1);
  control.lost = false;
  control.ignore = true;
  const off = await load();
  await assert.rejects(page.saveAdminState({ mode: 'auto' }, off.baselineSnapshot), /configuration-changed/);
  assert.equal(control.writes, 2);
});
