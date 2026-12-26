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
    FilterParameters: { Weight: 4, Tonemap: 'linear', ParamVisible: false, Hidden: 'private.parameter' }, Unknown: 'private.server',
  };
  const editor = { Id: 'ROOT', EditorType: 'Group',
    PropertyConditions: [{ AffectedPropertyId: id, TargetPropertyId: 'IsHdr10Enabled', ConditionType: 'Visible', SimpleCondition: 'IsTrue' },
      { AffectedPropertyId: button, TargetPropertyId: 'HasHdr10Parameters', ConditionType: 'Enabled', SimpleCondition: 'IsTrue' }],
    PostbackActions: [{ TargetEditorId: id, PostbackCommandId: 'RefreshCommand', CommandParameterPropertyId: id }],
    EditorItems: [{ EditorType: 'SelectSingle', Id: id, DisplayName: 'HDR10', ItemsSourceId: 'Filters', AllowEmpty: true,
      ExtensionButtons: [{ Id: button, EditorType: 'ButtonItem' }] }],
  };
  const control = { writes: 0, reject: false, wrongFilter: false, reset: true, commands: [] as string[] };
  const render = (Object: typeof data) => Response.json({
    IsSeparateForm: false, ShowResetToDefaults: control.reset, Form: { TypeName: 'ImageExtractionToneMappingUI', EditorRoot: editor, Object },
  }, { headers: { ETag: '"tone"' } });
  const parameters = (values: typeof data.FilterParameters, opening: boolean) => Response.json({
    IsSeparateForm: opening, ShowResetToDefaults: control.reset, Selection: id,
    FilterId: !opening && control.wrongFilter ? 'other' : 'tone', Caption: 'Tone',
    Form: {
      TypeName: 'ToneOptions', Object: values, DefaultObject: { Weight: 4, Tonemap: 'linear' },
      EditorRoot: { Id: 'ROOT', EditorType: 'Group',
        PropertyConditions: [{ AffectedPropertyId: 'Param', TargetPropertyId: 'ParamVisible', ConditionType: 'Visible', SimpleCondition: 'IsTrue' }],
        PostbackActions: [{ TargetEditorId: 'Tonemap', PostbackCommandId: 'RefreshCommand', CommandParameterPropertyId: 'Tonemap' }],
        EditorItems: [
          { Id: 'Weight', EditorType: 'Numeric', MinValue: 1, MaxValue: 8, DecimalPlaces: 0 },
          { Id: 'Tonemap', EditorType: 'SelectSingle', SelectOptions: [{ Value: 'linear' }, { Value: 'reinhard' }] },
          { Id: 'Param', EditorType: 'Numeric', AllowEmpty: true, DecimalPlaces: 6, DescriptionSourceId: 'ParamDescription' },
        ],
      },
    },
  });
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
      assert.equal(searchParams.get('Selection'), id);
      assert.equal(searchParams.get('FilterId'), 'tone');
      assert.equal(searchParams.get('IsAccepted'), 'true');
      return render({ ...body.Parent, FilterParameters: body.Parameters });
    }
    assert.equal(pathname, base + '/Command');
    assert.equal(searchParams.get('ItemId'), searchParams.get('Data'));
    const command = searchParams.get('CommandId')!;
    control.commands.push(command);
    if (searchParams.get('IsSubForm') === 'true') {
      assert.equal(command, 'RefreshCommand');
      assert.equal(searchParams.get('Selection'), id);
      assert.equal(searchParams.get('FilterId'), 'tone');
      assert.equal(body.Parameters.Hidden, 'private.parameter');
      if (searchParams.has('Data')) assert.equal(searchParams.get('Data'), body.Parameters.Tonemap);
      return parameters({ ...body.Parameters, ParamVisible: body.Parameters.Tonemap === 'reinhard',
        ParamDescription: 'Curve of the selected algorithm' }, false);
    }
    assert.equal(searchParams.get('IsSubForm'), 'false');
    assert.equal(body.Parameters, null);
    if (command === 'ResetCommand') return render({ ...body.Parent, [id]: 'tone', HasHdr10Parameters: true });
    if (command === 'RefreshCommand') {
      assert.equal(searchParams.get('ItemId') ?? '', body.Parent[id]);
      return render(control.reject ? data : { ...body.Parent, HasHdr10Parameters: body.Parent[id] === 'tone' });
    }
    assert.equal(command, 'FilterOptionsCommand');
    assert.equal(searchParams.get('ItemId'), id);
    return parameters(data.FilterParameters, true);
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

test('filter refresh stays bound to its parent, exposes algorithm settings and preserves opaque parameters on reset', async () => {
  const { admin, load, control, data } = await fixture();
  const link = (await load()).pages![0]!.value;
  const before = await load(link);
  assert.ok(before.editableFields!.includes('Tonemap'));
  assert.equal(Object.hasOwn(before.values, 'Param'), false);
  await assert.rejects(admin.saveAdminState({ Param: 0.6 }, before.baselineSnapshot), /forbidden/);
  control.wrongFilter = true;
  await assert.rejects(admin.saveAdminState({ Tonemap: 'reinhard' }, before.baselineSnapshot), /configuration-changed/);
  assert.equal(control.writes, 0);
  control.wrongFilter = false;
  const selected = await admin.saveAdminState({ Tonemap: 'reinhard' }, before.baselineSnapshot);
  assert.equal(selected.schema.sections.flatMap(group => group.fields).find(field => field.id === 'Param')?.description,
    'Curve of the selected algorithm');
  const tuned = await admin.saveAdminState({ Param: 0.253125, Weight: 7 }, selected.baselineSnapshot);
  assert.equal(tuned.values.Param, 0.253125);
  await assert.rejects(admin.performAdminAction('@defaults', { Weight: 8 }, tuned.baselineSnapshot), /forbidden/);
  const reset = await admin.performAdminAction('@defaults', {}, tuned.baselineSnapshot);
  assert.equal(reset.outcome, 'completed');
  assert.equal(data.FilterParameters.Weight, 4);
  assert.equal(data.FilterParameters.Tonemap, 'linear');
  assert.equal(data.FilterParameters.Hidden, 'private.parameter');
  assert.equal(control.writes, 3);
  await assert.rejects(admin.performAdminAction('@defaults', {}, tuned.baselineSnapshot));
});

test('filter preview never saves and commits a newly revealed parameter with its algorithm in one write', async () => {
  const { admin, data, load, control } = await fixture();
  const page = (await load()).pages![0]!.value;
  const initial = await load(page);
  assert.deepEqual(initial.previewFields, ['Tonemap']);
  const selection = { Tonemap: 'reinhard' };
  await assert.rejects(admin.previewAdminState({ ...selection, Weight: 7 }, initial.baselineSnapshot), /forbidden/);
  await assert.rejects(admin.previewAdminState({ Tonemap: 'absent' }, initial.baselineSnapshot), /invalid-setting/);
  control.wrongFilter = true;
  await assert.rejects(admin.previewAdminState(selection, initial.baselineSnapshot), /configuration-changed/);
  control.wrongFilter = false;
  const preview = await admin.previewAdminState(selection, initial.baselineSnapshot);
  assert.ok(preview.editableFields!.includes('Param'));
  assert.equal(preview.values.Tonemap, 'reinhard');
  assert.doesNotMatch(JSON.stringify(preview), /private\.|FilterOptionsCommand|Unknown/);
  await assert.rejects(admin.saveAdminState(selection, initial.baselineSnapshot), /configuration-changed/);
  await assert.rejects(admin.saveAdminState({ Param: 0.3 }, preview.baselineSnapshot), /configuration-changed/);
  await assert.rejects(admin.performAdminAction('@defaults', {}, preview.baselineSnapshot), /forbidden/);
  const back = await admin.previewAdminState({ Tonemap: 'linear' }, preview.baselineSnapshot);
  assert.equal(Object.hasOwn(back.values, 'Param'), false);
  const staged = await admin.previewAdminState(selection, back.baselineSnapshot);
  assert.equal(control.writes, 0);
  assert.equal(data.FilterParameters.Tonemap, 'linear');
  const edits = { ...selection, Param: 0.375, Weight: 7 };
  data.FilterParameters.Weight = 8;
  await assert.rejects(admin.saveAdminState(edits, staged.baselineSnapshot), /configuration-changed/);
  assert.equal(control.writes, 0);
  data.FilterParameters.Weight = 4;
  data.Unknown = 'private.latest';
  const saved = await admin.saveAdminState(edits, staged.baselineSnapshot);
  assert.equal(control.writes, 1);
  assert.equal(data.Unknown, 'private.latest');
  for (const [field, value] of Object.entries(edits)) assert.equal(saved.values[field], value);
  assert.equal((await load(page)).values.Param, 0.375);
});

test('parent reset uses the advertised server command and rejects a withdrawn or superseded reset', async () => {
  const { admin, load, id, data, control } = await fixture();
  const initial = await load();
  const edited = await admin.saveAdminState({ [id]: 'linear' }, initial.baselineSnapshot);
  data.Unknown = 'private.new';
  await assert.rejects(admin.performAdminAction('@defaults', {}, edited.baselineSnapshot), /configuration-changed/);
  const current = await load();
  control.reset = false;
  await assert.rejects(admin.performAdminAction('@defaults', {}, current.baselineSnapshot), /forbidden/);
  assert.equal(control.writes, 1);
  control.reset = true;
  await admin.performAdminAction('@defaults', {}, (await load()).baselineSnapshot);
  assert.equal(data.Hdr10ToneMappingFilter, 'tone');
  assert.equal(data.Unknown, 'private.new');
  assert.deepEqual(control.commands, ['RefreshCommand', 'ResetCommand']);
  assert.equal(control.writes, 2);
});
