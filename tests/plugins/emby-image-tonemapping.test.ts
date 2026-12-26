import assert from 'node:assert/strict';
import test from 'node:test';
import { embyAdmin } from '../../packages/plugins/source-emby/admin.mjs';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

async function fixture() {
  const owner = 'e'.repeat(32);
  const id = 'Hdr10ToneMappingFilter', button = id + 'Options';
  const base = '/Encoding/ImageExtractionToneMapParameters';
  const data = {
    Hdr10ToneMappingFilter: 'tone', HasHdr10Parameters: true, IsHdr10Enabled: true,
    Filters: [{ Value: '', Name: 'Off' }, { Value: 'tone', Name: 'Tone' }, { Value: 'linear', Name: 'Linear' }],
    Hdr10ToneMappingFilterOptions: { IsEnabled: true, IsVisible: true, Data1: 'FilterOptionsCommand',
      CommandId: 'FilterOptionsCommand', Data2: id },
    FilterParameters: { Weight: 4, Hidden: 'private.parameter' }, Unknown: 'private.server',
  };
  const editor = { Id: 'ROOT', EditorType: 'Group',
    PropertyConditions: [{ AffectedPropertyId: id, TargetPropertyId: 'IsHdr10Enabled', ConditionType: 'Visible', SimpleCondition: 'IsTrue' },
      { AffectedPropertyId: button, TargetPropertyId: 'HasHdr10Parameters', ConditionType: 'Enabled', SimpleCondition: 'IsTrue' }],
    PostbackActions: [{ TargetEditorId: id, PostbackCommandId: 'RefreshCommand', CommandParameterPropertyId: id }],
    EditorItems: [{ EditorType: 'SelectSingle', Id: id, DisplayName: 'HDR10', ItemsSourceId: 'Filters', AllowEmpty: true,
      ExtensionButtons: [{ Id: button, EditorType: 'ButtonItem' }] }],
  };
  const render = (Object: typeof data) => Response.json({
    IsSeparateForm: false, Form: { TypeName: 'ImageExtractionToneMappingUI', EditorRoot: editor, Object },
  }, { headers: { ETag: '"tone"' } });
  const control = { writes: 0, reject: false, commands: [] as string[] };
  const admin = embyAdmin(async (path, init) => {
    if (path === 'Users/user') return Response.json({ Id: 'user', ServerId: 'server', Policy: { IsAdministrator: true } });
    if (path === 'System/Info') return Response.json({ Id: 'server' });
    if (path.startsWith('web/ConfigurationPages?')) return Response.json([
      { Name: 'Transcoding', PluginId: owner }, { Name: 'Hwa', MenuSection: 'transcoding', EnableInMainMenu: true, PluginId: owner },
    ]);
    if (path === 'Encoding/HwaConfig') return Response.json({ IsInitialized: true });
    const { pathname, searchParams } = new URL(path, 'https://server.example/');
    if (init?.method !== 'POST') { assert.equal(pathname, base); return render(data); }
    const body = JSON.parse(String(init.body));
    if (pathname === base) {
      assert.equal(new Headers(init.headers).get('if-match'), '"tone"');
      assert.equal(body.Unknown, data.Unknown);
      assert.equal(body.FilterParameters.Hidden, 'private.parameter');
      control.writes++;
      Object.assign(data, body);
      return new Response(null, { status: 204 });
    }
    assert.equal(body.Parent.Unknown, data.Unknown);
    if (pathname === base + '/SubOptions') {
      assert.equal(searchParams.get('Selection'), 'hdr');
      assert.equal(searchParams.get('FilterId'), 'tone');
      assert.equal(searchParams.get('IsAccepted'), 'true');
      return render({ ...body.Parent, FilterParameters: body.Parameters });
    }
    assert.equal(pathname, base + '/Command');
    assert.equal(searchParams.get('IsSubForm'), 'false');
    assert.equal(searchParams.get('ItemId'), searchParams.get('Data'));
    assert.equal(body.Parameters, null);
    const command = searchParams.get('CommandId')!;
    control.commands.push(command);
    if (command === 'RefreshCommand') {
      assert.equal(searchParams.get('ItemId') ?? '', body.Parent[id]);
      return render(control.reject ? data : { ...body.Parent, HasHdr10Parameters: body.Parent[id] === 'tone' });
    }
    assert.equal(command, 'FilterOptionsCommand');
    assert.equal(searchParams.get('ItemId'), id);
    return Response.json({ IsSeparateForm: true, Selection: 'hdr', FilterId: 'tone', Caption: 'Tone',
      Form: { TypeName: 'ToneOptions', Object: data.FilterParameters, EditorRoot: {
        Id: 'ROOT', EditorType: 'Group', EditorItems: [{ Id: 'Weight', EditorType: 'Numeric', MinValue: 1, MaxValue: 8, DecimalPlaces: 0 }],
      } } });
  }, 'user', 'server', 'en-US', 'https://server.example/emby/');
  await admin.loadAdminState();
  const load = async (page = 'encoder-images') => {
    const view = await admin.loadAdminState(page);
    const schema = validateUiSchema(view.schema);
    assert.ok(schema.valid, JSON.stringify(schema));
    assert.doesNotMatch(JSON.stringify(view), /private\.|FilterOptionsCommand|Unknown/);
    return view;
  };
  return { admin, id, editor, data, load, control };
}

test('tone mapping validates the declared refresh before persisting a selection and preserves new sibling values', async () => {
  const { admin, load, data, id, control } = await fixture();
  const before = await load();
  const child = before.pages![0]!.value;
  data.Unknown = 'private.new';
  await assert.rejects(admin.saveAdminState({ [id]: 'unknown' }, before.baselineSnapshot), /invalid-setting/);
  control.reject = true;
  await assert.rejects(admin.saveAdminState({ [id]: 'linear' }, before.baselineSnapshot), /configuration-changed/);
  assert.equal(control.writes, 0);
  control.reject = false;
  const saved = await admin.saveAdminState({ [id]: 'linear' }, before.baselineSnapshot);
  assert.equal(saved.values[id], 'linear');
  assert.equal(data.Hdr10ToneMappingFilter, 'linear');
  assert.equal(saved.pages!.length, 0);
  assert.equal(data.Unknown, 'private.new');
  await assert.rejects(load(child), /forbidden/);
  assert.deepEqual(control.commands, ['RefreshCommand', 'RefreshCommand']);
  assert.equal(control.writes, 1);
});

test('filter parameter changes apply to the selected parent and recheck command availability', async () => {
  const { admin, load, data, control } = await fixture();
  const root = await load();
  const child = await load(root.pages![0]!.value);
  assert.equal(child.values.Weight, 4);
  await assert.rejects(admin.saveAdminState({ Weight: 10 }, child.baselineSnapshot), /invalid-setting/);
  const after = await admin.saveAdminState({ Weight: 6 }, child.baselineSnapshot);
  assert.equal(after.values.Weight, 6);
  assert.equal(data.FilterParameters.Weight, 6);
  assert.equal(control.writes, 1);
  data.Hdr10ToneMappingFilterOptions.IsEnabled = false;
  await assert.rejects(admin.saveAdminState({ Weight: 2 }, after.baselineSnapshot), /configuration-changed/);
  assert.equal(control.writes, 1);
  assert.equal((await load()).pages!.length, 0);
});

test('unknown or changed postback commands cannot be sent by a filter or its child editor', async () => {
  const { admin, editor, load, id, control } = await fixture();
  const root = await load();
  editor.PostbackActions[0]!.PostbackCommandId = 'OtherCommand';
  await assert.rejects(admin.saveAdminState({ [id]: 'linear' }, root.baselineSnapshot), /forbidden/);
  const changed = await load();
  assert.deepEqual(changed.editableFields, []);
  assert.equal(changed.pages!.length, 0);
  assert.deepEqual(control.commands, []);
  assert.equal(control.writes, 0);
});
