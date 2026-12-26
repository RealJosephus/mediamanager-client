import assert from 'node:assert/strict';
import test from 'node:test';
import { embyAdmin } from '../../packages/plugins/source-emby/admin.mjs';
import { validateUiSchema, type SourceAdminState } from '../../packages/plugin-sdk/src/index.ts';

async function hardware() {
  const plugin = '9'.repeat(32);
  const control = { paid: false, authorized: true, fail: false, cancelled: 0, calls: [] as string[], target: 'private.slot',
    effect: false, saved: 'auto', title: '', ignore: false };
  const graph = {
    ConfigMode: 'Basic', ConfigRevision: 7, HasUnsavedChanges: false, IsInitialized: true, ShowDeviceSelector: true,
    BasicModeOptions: [{ NodeId: 'auto', Text: 'Auto' }, { NodeId: 'private.software', Text: 'Off' }], BasicSelectedNodeId: 'auto',
    Root: { Id: 'private.root', NodeType: 'Root', Nodes: [
      { Id: 'private.software', PrimaryText: 'Software', State: 'Fallback', IsFocusable: true, InsertAt: 'private.slot',
        CanMove: { Down: control.target, Left: 'unknown' },
        Commands: [{ CommandType: 'Insert', Caption: 'Insert' }, { CommandType: 'Move', Caption: 'Move' },
          { CommandType: 'ToggleEnabled', Caption: 'Enable' }, { CommandType: 'Delete', Caption: 'Delete', IsEnabled: false },
          { CommandType: 'Options', Caption: 'Codec settings', OpensForm: true }] },
      { Id: 'private.slot', NodeType: 'Connector',
        InsertCommands: [{ CommandType: 'InsertFilter', Caption: 'Filter', CommandData: 'private.payload' }] },
    ] },
  };
  const wire: unknown[] = [];
  const admin = embyAdmin(async (path, init) => {
    const { pathname, searchParams } = new URL(path, 'https://server.example/');
    if (path === 'Users/user') return Response.json({ Id: 'user', ServerId: 'server', Policy: { IsAdministrator: control.authorized } });
    if (path === 'System/Info') return Response.json({ Id: 'server', HardwareAccelerationRequiresPremiere: true });
    if (path === 'Plugins/SecurityInfo') return Response.json({ IsMBSupporter: control.paid, SupporterKey: 'private.key' });
    if (path.startsWith('web/ConfigurationPages?')) return Response.json([
      { Name: 'Transcoding', PluginId: plugin }, { Name: 'Hwa', MenuSection: 'transcoding', EnableInMainMenu: true, PluginId: plugin },
    ]);
    if (path === 'Encoding/HwaConfig') return Response.json(graph);
    if (path === 'Encoding/HwaConfigHasChanges') return Response.json(graph.HasUnsavedChanges);
    if (pathname === '/Encoding/HwaNodeOptions') {
      assert.equal(searchParams.get('NodeId'), 'private.software');
      assert.equal(searchParams.get('EditorType'), 'Options');
      if (init?.method !== 'POST') return Response.json({ Caption: 'Codec options',
        Form: { TypeName: 'Codec', Object: { Fast: control.effect, Extra: 'private.state' },
          EditorRoot: { Id: 'ROOT', EditorType: 'Group', EditorItems: [{ EditorType: 'Boolean', Id: 'Fast', DisplayName: 'Fast' }] } } });
    }
    assert.equal(init?.method, 'POST');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    wire.push(body);
    control.calls.push(pathname);
    switch (pathname) {
      case '/Encoding/HwaBasicDevice':
        if (!control.ignore) graph.BasicSelectedNodeId = body.NodeId;
        graph.HasUnsavedChanges = graph.BasicSelectedNodeId !== control.saved;
        if (control.fail) throw Error('transport');
        return Response.json(graph);
      case '/Encoding/HwaConfigSave':
        control.title = body.Name;
        graph.HasUnsavedChanges = false;
        graph.ConfigRevision++;
        control.saved = graph.BasicSelectedNodeId;
        return Response.json({ WasSaved: true, GraphView: graph });
      case '/Encoding/HwaConfigDiscardChanges':
        assert.equal(body, undefined);
        graph.BasicSelectedNodeId = control.saved;
        graph.HasUnsavedChanges = false;
        return Response.json(graph);
      case '/Encoding/HwaConfigCommand':
        graph.HasUnsavedChanges = true;
        return Response.json(graph);
      case '/Encoding/HwaNodeOptions':
        assert.equal(body.Extra, 'private.state');
        control.effect = body.Fast;
        graph.HasUnsavedChanges = true;
        return new Response(null, { status: 204 });
      case '/Encoding/HwaNodeOptionsCancel':
        assert.deepEqual(body, { NodeId: 'private.software', EditorType: 'Options' });
        control.cancelled++;
        return new Response(null, { status: 204 });
      default: throw Error('Unexpected request ' + path);
    }
  }, 'user', 'server', 'en-US', 'https://server.example/emby/');
  const menu = await admin.loadAdminState();
  const link = menu.pages!.find(page => page.value === 'encoder-hardware')!;
  async function load(page = link.value) {
    const state = await admin.loadAdminState(page);
    const schema = validateUiSchema(state.schema);
    assert.ok(schema.valid, JSON.stringify(schema));
    assert.deepEqual(Object.keys(state.baselineSnapshot), ['revision']);
    assert.doesNotMatch(JSON.stringify(state), /private\.|HwaConfig|FilterId/);
    return state;
  }
  const act = (state: SourceAdminState, id: string, input: Record<string, unknown> = {}) =>
    admin.performAdminAction(id, input, state.baselineSnapshot);
  return { admin, control, graph, load, act, wire };
}

test('device selection remains in the server draft until explicit save or discard and rechecks the subscription', async () => {
  const { control, graph, load, act, wire } = await hardware();
  const locked = await load();
  assert.equal(locked.values.currentDevice, 'Auto');
  assert.equal(locked.pages?.length, 0);
  await assert.rejects(act(locked, 'choose', { device: 'choice.1' }), /forbidden/);
  control.paid = true;
  const view = await load();
  assert.equal(view.values.device, 'choice.0');
  await assert.rejects(act(view, 'save'), /forbidden/);
  await assert.rejects(act(view, 'choose', { device: 'private.software' }), /invalid-setting/);
  control.paid = false;
  await assert.rejects(act(view, 'choose', { device: 'choice.1' }), /forbidden/);
  control.paid = true;
  graph.ConfigRevision++;
  await assert.rejects(act(view, 'choose', { device: 'choice.1' }), /configuration-changed/);
  assert.deepEqual(wire, []);
  const ready = await load();
  await act(ready, 'choose', { device: 'choice.1' });
  assert.equal(control.saved, 'auto');
  assert.equal(graph.HasUnsavedChanges, true);
  assert.equal(graph.BasicSelectedNodeId, 'private.software');
  await assert.rejects(act(ready, 'choose', { device: 'choice.0' }), /configuration-changed/);
  await act(await load(), 'discard');
  assert.equal(graph.BasicSelectedNodeId, 'auto');
  await act(await load(), 'choose', { device: 'choice.1' });
  const review = await load();
  await assert.rejects(act(review, 'save', { name: 'Unexpected' }), /forbidden/);
  await act(review, 'save');
  assert.equal(control.saved, 'private.software');
  assert.equal(graph.HasUnsavedChanges, false);
  assert.deepEqual(wire.at(-1), { Name: null });
});

test('hardware graph commands are limited to the exact enabled positions, inserts and dialog on the reviewed server', async () => {
  const { admin, control, graph, load, act, wire } = await hardware();
  graph.ConfigMode = 'Expert';
  graph.ShowDeviceSelector = false;
  control.paid = true;
  async function command(label: string) {
    const state = await load();
    const actions = state.schema.sections.flatMap(section => section.fields.filter(field => field.id.startsWith('command.')));
    assert.deepEqual(actions.map(action => action.label), ['Insert · Filter', 'Move ↓', 'Enable']);
    await act(state, actions.find(field => field.label === label)!.id);
  }
  await command('Insert · Filter');
  await command('Move ↓');
  await command('Enable');
  assert.deepEqual(wire, [
    { NodeId: null, CommandType: 'InsertFilter', TargetId: 'private.slot', Data: 'private.payload' },
    { NodeId: 'private.software', CommandType: 'Move', TargetId: 'private.slot', Data: null },
    { NodeId: 'private.software', CommandType: 'ToggleEnabled', TargetId: null, Data: null },
  ]);
  const options = await load((await load()).pages![0]!.value);
  assert.equal(options.values.Fast, false);
  await admin.saveAdminState({ Fast: true }, options.baselineSnapshot);
  assert.equal(control.effect, true);
  const latest = await load();
  assert.equal(control.cancelled, 1);
  await act(latest, 'save', { name: 'Studio' });
  assert.equal(control.title, 'Studio');
  assert.equal(graph.HasUnsavedChanges, false);
  await load((await load()).pages![0]!.value);
  await admin.dispose();
  assert.equal(control.cancelled, 2);
});

test('an accepted hardware operation without a response cannot be replayed and an ignored selection is detected', async () => {
  const { control, load, act } = await hardware();
  control.paid = true;
  const stage = await load();
  control.fail = true;
  await assert.rejects(act(stage, 'choose', { device: 'choice.1' }), /transport/);
  await assert.rejects(act(stage, 'choose', { device: 'choice.1' }), /configuration-changed/);
  assert.equal(control.calls.length, 1);
  control.fail = false;
  control.ignore = true;
  await assert.rejects(act(await load(), 'choose', { device: 'choice.0' }), /configuration-changed/);
});
