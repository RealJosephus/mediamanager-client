import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRealtimeSockets } from '../../packages/app-state/src/realtime-sockets.ts';
import { createMemoryBackend, createScopedStorage, isUiFieldVisible, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource, restoreSource } from '../../packages/plugins/source-emby/catalog.mjs';
import { verifyEmbyEncoding } from './server-admin.mjs';

const codecPath = 'Encoding/CodecParameters?' + new URLSearchParams({ CodecId: 'V-E-libx264', ParameterContext: 'Playback' });
const tonePath = 'Encoding/FullToneMapOptions';
const fields = state => state.schema.sections.flatMap(section => section.fields);
const byId = (state, id) => fields(state).find(field => field.id === id);

export async function verifyEmbyAdmin(t, { root, admin, eventually, username, password, guest }) {
  assert.equal(root.hostname, '127.0.0.1');
  assert.equal(root.pathname, '/emby/');
  const writes = [];
  const directoryRequests = [];
  function context(slot) {
    return { address: root.origin, appVersion: '1', deviceId: randomUUID(), locale: 'en-US',
      storage: createScopedStorage(createMemoryBackend(), 'source-emby', slot),
      async fetch(url, init) {
        assert.equal(url.origin, root.origin);
        assert.ok(url.pathname.startsWith(root.pathname));
        assert.equal(init.redirect, 'error');
        if (init.method === 'POST') {
          const path = url.pathname.slice(root.pathname.length);
          writes.push([slot, path]);
          if (path.startsWith('Environment/')) directoryRequests.push([slot, path, JSON.parse(init.body)]);
        }
        const response = await fetch(url, init);
        if (!response.ok && /\/(?:Encoding\/(?:ToneMapOptions|CodecInformation\/Video|CodecConfiguration\/Defaults)|Plugins\/SecurityInfo)$/.test(url.pathname)) {
          t.diagnostic('Emby encoder discovery ' + url.pathname + ' returned ' + response.status);
        }
        return response;
      } };
  }
  async function connect(slot, name, pw) {
    const ctx = context(slot);
    const opened = await connectSource({ address: root.origin, username: name, password: pw }, ctx);
    t.after(() => opened.signOut());
    return { opened, restored: await restoreSource(ctx) };
  }
  const ordinary = await connect('reader', guest, '');
  const { Policy } = await (await admin('Users/' + ordinary.opened.userId)).json();
  assert.equal(Policy.IsAdministrator, false);
  // Some releases grant subtitle downloads to newly created viewers.
  // This only permits the item editor, including after session recovery.
  const itemGrant = Policy.EnableSubtitleDownloading === true || Policy.EnableSubtitleManagement === true ||
    Policy.EnableContentDeletion === true || !!Policy.EnableContentDeletionFromFolders?.length;
  for (const session of [ordinary.opened, ordinary.restored]) {
    assert.equal(session.realtime.adminFeeds, undefined);
    assert.equal(session.loadAdminState, undefined);
    assert.equal(session.saveAdminState, undefined);
    if (itemGrant) {
      assert.equal(typeof session.loadItemAdminState, 'function');
      assert.equal(typeof session.performAdminAction, 'function');
      await assert.rejects(session.loadItemAdminState('encoding', 'form'), /forbidden/);
      await assert.rejects(session.performAdminAction('@defaults', {}, { page: 'encoding' }), /forbidden/);
    } else {
      assert.equal(session.loadItemAdminState, undefined);
      assert.equal(session.performAdminAction, undefined);
    }
    assert.equal(session.browseAdminDirectory, undefined);
  }
  const { opened, restored: owner } = await connect('owner', username, password);
  assert.ok(opened.realtime.adminFeeds);
  assert.deepEqual(owner.realtime.adminFeeds, opened.realtime.adminFeeds);
  const index = await owner.loadAdminState();
  assert.ok(validateUiSchema(index.schema).valid);
  assert.ok(index.pages.some(page => page.value === 'encoding'));
  const legacyVideo = index.pages.some(page => page.value === 'tone-mapping');
  await verifyEmbyEncoding(owner, async () => (await admin('System/Configuration/encoding')).json(),
    original => admin('System/Configuration/encoding', 'POST', original), '/transcode-check/temporary', legacyVideo ? 'emby' : 'generic');
  const rawPages = await (await admin('web/ConfigurationPages?' + new URLSearchParams({
    PageType: 'PluginConfiguration', UserId: owner.userId, EnableInUserMenu: 'false',
  }))).json();
  const pluginPages = rawPages.filter(p => /^\/?genericui\?PageId=/i.test(p.Href));
  assert.equal(index.pages.filter(p => p.value.startsWith('ui:')).length, pluginPages.length);
  const pluginKey = p => 'ui:' + p.PluginId.toLowerCase() + ':' + new URLSearchParams(p.Href.split('?')[1]).get('PageId');
  await assert.rejects(owner.loadAdminState('https://outside.invalid/emby/UI/Command'), /forbidden/);
  const form = async page => {
    const state = await owner.loadAdminState(page, 'form');
    assert.ok(validateUiSchema(state.schema).valid);
    assert.equal(state.document, undefined);
    assert.deepEqual(Object.keys(state.baselineSnapshot), ['revision']);
    return state;
  };
  assert.ok(index.pages.some(page => page.value === 'plugins'));
  const plugins = await form('plugins');
  assert.deepEqual(plugins.pages.map(page => page.value), ['installed', 'packages']);
  const inventory = await (await admin('Plugins')).json();
  const installed = await form('installed');
  assert.equal(plugins.live.topic, 'extensions');
  assert.equal(installed.live.topic, 'extensions');
  assert.equal(fields(installed).some(field => /^plugin:(Enable|Disable):/.test(field.id)), false);
  for (const plugin of inventory) {
    const section = installed.schema.sections.find(item =>
      item.id === 'installed:' + plugin.Id.toLowerCase().replaceAll('-', '') + ':' + plugin.Version);
    assert.ok(section, 'Missing installed version for ' + plugin.Name);
    assert.equal(section.title, plugin.Name + ' ' + plugin.Version);
    if (plugin.CanUninstall === false || plugin.IsCorePlugin) assert.equal(section.fields.length, 1);
  }
  await assert.rejects(owner.loadAdminState('repositories'), /forbidden/);
  let started;
  await t.test('one administrator socket refreshes Emby views after another login and a library scan', async () => {
    const topics = ['sessions', 'tasks', 'activity', 'extensions'];
    const before = await form('sessions');
    assert.equal(before.live.topic, 'sessions');
    for (const topic of ['activity', 'tasks']) assert.equal((await form(topic)).live.topic, topic);
    const notices = [];
    const sockets = createRealtimeSockets(notice => notices.push(notice));
    const slot = { ...owner.realtime, slotId: 'owner' };
    const wait = async (label, check) => {
      const deadline = Date.now() + 18000;
      while (!check() && Date.now() < deadline) await delay(50);
      assert.ok(check(), label + ' received ' + notices.map(n => n.topic ?? n.type).join(', '));
    };
    try {
      sockets.replace([{ ...slot, adminTopics: topics }]);
      await wait('dashboard connection', () => sockets.isConnected('owner'));
      await connect('separate-device', guest, '');
      // The task feed is change-driven on recent Emby releases. A new
      // session changes the activity log but does not execute a task.
      const scan = async () => (await (await admin('ScheduledTasks')).json()).find(task => task.Key === 'RefreshLibrary');
      const idle = await eventually('idle library scan', async () => {
        const task = await scan();
        return task?.State === 'Idle' && task;
      });
      const task = await form('task:' + idle.Id);
      const start = byId(task, 'startTask:' + idle.Id);
      assert.ok(start);
      started = 'ScheduledTasks/Running/' + idle.Id;
      const prior = notices.length;
      assert.equal((await owner.performAdminAction(start.id, {}, task.baselineSnapshot)).outcome, 'completed');
      await eventually('completed library scan', async () => {
        const next = await scan();
        return next.State === 'Idle' && next.LastExecutionResult?.Status === 'Completed'
          && next.LastExecutionResult.EndTimeUtc !== idle.LastExecutionResult?.EndTimeUtc;
      });
      await wait('scan update', () => notices.slice(prior).some(n => n.topic === 'tasks'));
      await wait('dashboard topics', () => topics.every(topic => notices.some(n => n.topic === topic)));
      const after = await form('sessions');
      assert.ok(after.schema.sections.length > before.schema.sections.length);
      assert.equal(notices.filter(n => n.type === 'connected').length, 1);
      for (const notice of notices.filter(n => n.type === 'admin-update')) {
        assert.deepEqual(notice, { type: 'admin-update', slotId: 'owner', topic: notice.topic });
      }
      sockets.replace([slot]);
      assert.ok(sockets.isConnected('owner'));
    } finally { await sockets.close(); }
  });
  if (!legacyVideo) {
    const page = pluginPages.find(p => p.Name === 'SubtitleProcessing');
    assert.ok(page, 'Expected the built-in subtitle editor on this release');
    const encoding = await owner.loadAdminState('encoding');
    assert.ok(encoding.pages.some(option => option.value === pluginKey(page)));
    assert.ok(encoding.pages.every(option => index.pages.some(entry => entry.value === option.value)));
    assert.ok(encoding.pages.some(option => option.value === 'encoder-hardware'));
    const hardware = await form('encoder-hardware');
    const graph = await (await admin('Encoding/HwaConfig')).json();
    assert.equal(graph.IsInitialized, true);
    assert.equal(hardware.values.mode, graph.ModeLegend || graph.ConfigMode);
    assert.ok(!JSON.stringify(hardware).includes(graph.Root.Id));
    if (graph.ShowDeviceSelector && graph.ConfigMode === 'Basic') {
      const current = graph.BasicModeOptions.find(option => option.NodeId === graph.BasicSelectedNodeId);
      if (byId(hardware, 'device')) {
        const selected = byId(hardware, 'device').options.find(option => option.value === hardware.values.device);
        assert.equal(selected.label, current.Text);
        assert.notEqual(selected.value, current.NodeId);
      } else {
        assert.equal(hardware.values.currentDevice, current.Text);
        await assert.rejects(owner.performAdminAction('choose', { device: 'choice.0' }, hardware.baselineSnapshot), /forbidden/);
      }
    }
    assert.equal((await (await admin('Encoding/HwaConfig')).json()).HasUnsavedChanges, graph.HasUnsavedChanges);
    const imagePath = 'Encoding/ImageExtractionToneMapParameters';
    const imageForm = async () => (await (await admin(imagePath)).json()).Form;
    const original = await imageForm();
    const filters = await form('encoder-images');
    const key = 'Hdr10ToneMappingFilter';
    assert.equal(filters.values[key], original.Object[key]);
    assert.ok(filters.editableFields.includes(key));
    const other = byId(filters, key).options.find(entry => entry.value && !entry.disabled && entry.value !== original.Object[key]);
    assert.ok(other);
    const filterPage = filters.pages[0].value;
    const parameters = await form(filterPage);
    assert.ok(parameters.editableFields.includes('Tonemap'));
    assert.ok(byId(parameters, 'Tonemap').options.some(entry => entry.value === 'reinhard' && !entry.disabled));
    assert.ok(!JSON.stringify(parameters).includes('FilterParameters'));
    try {
      const defaults = parameters.values.Tonemap;
      assert.deepEqual(parameters.previewFields, ['Tonemap']);
      const adjusted = await owner.previewAdminState({ Tonemap: 'reinhard' }, parameters.baselineSnapshot);
      assert.equal(adjusted.values.Tonemap, 'reinhard');
      assert.ok(adjusted.editableFields.includes('Param'));
      assert.ok(byId(adjusted, 'Param').description);
      assert.deepEqual((await imageForm()).Object, original.Object);
      const customized = await owner.saveAdminState({ Tonemap: 'reinhard', Param: 0.375 }, adjusted.baselineSnapshot);
      assert.equal(customized.values.Tonemap, 'reinhard');
      assert.equal(customized.values.Param, 0.375);
      const fresh = await form(filterPage);
      assert.equal(fresh.values.Param, 0.375);
      assert.equal((await owner.performAdminAction('@defaults', {}, fresh.baselineSnapshot)).outcome, 'completed');
      const defaultsRead = await form(filterPage);
      assert.equal(defaultsRead.values.Tonemap, defaults);
      assert.equal(byId(defaultsRead, 'Param'), undefined);
      const current = await form('encoder-images');
      const saved = await owner.saveAdminState({ [key]: other.value }, current.baselineSnapshot);
      assert.equal(saved.values[key], other.value);
      assert.equal((await imageForm()).Object[key], other.value);
      assert.equal((await owner.performAdminAction('@defaults', {}, saved.baselineSnapshot)).outcome, 'completed');
      assert.equal((await imageForm()).Object[key], original.DefaultObject[key]);
    } finally {
      await admin(imagePath, 'POST', original.Object);
      assert.equal((await imageForm()).Object[key], original.Object[key]);
    }
    t.diagnostic('Encoder pages ' + JSON.stringify(encoding.pages.map(option => option.value.split(':').at(-1))));
    const state = await form(pluginKey(page));
    const pageId = new URLSearchParams(page.Href.split('?')[1]).get('PageId');
    const path = 'UI/View?' + new URLSearchParams({ PageId: pageId, ClientLocale: 'en-US' });
    const stage = await (await admin(path)).json();
    const container = stage.EditObjectContainer;
    t.diagnostic(JSON.stringify({ pageId, properties: Object.keys(container.Object),
      fields: fields(state).map(f => f.id), tabs: state.pages.map(p => p.value.split(':').at(-1)) }));
    const tabs = (stage.TabPageInfos ?? []).filter(tab => tab.PluginId?.toLowerCase() === page.PluginId.toLowerCase() && tab.PageId !== pageId);
    assert.deepEqual(state.pages.map(p => p.value).sort(), tabs.map(pluginKey).filter(key => key !== pluginKey(page)).sort());
    if (Object.hasOwn(container.Object, 'EnableSubtitleExtraction')) {
      assert.equal(byId(state, 'EnableSubtitleExtraction')?.kind, 'switch');
      assert.ok(state.pages.some(p => p.value.endsWith(':SubtitleOcrConversion')));
      assert.ok(!state.editableFields.includes('EnableSubtitleExtraction'), 'The fixture has no Premiere subscription');
      await assert.rejects(owner.saveAdminState({ EnableSubtitleExtraction: !state.values.EnableSubtitleExtraction }, state.baselineSnapshot), /forbidden/);
      assert.ok(!index.pages.some(p => p.value.startsWith('codec:') || p.value === 'tone-mapping'));
    } else {
      const switches = fields(state).filter(field => field.kind === 'switch');
      assert.ok(switches.length, 'Expected subtitle processing switches');
      for (const field of switches) {
        assert.equal(typeof state.values[field.id], 'boolean');
        const value = field.id.split('.').reduce((object, key) => object?.[key], container.Object);
        assert.equal(state.values[field.id], value ?? false);
      }
    }
    // Verify the ordinary PageSave wire envelope on the single-writer fixture. Leave all premium options as supplied.
    assert.ok(stage.Commands.some(c => c.CommandId === 'PageSave' && c.IsEnabled && c.IsVisible));
    const reply = await (await admin('UI/Command', 'POST', { PageId: pageId, CommandId: 'PageSave',
      Data: JSON.stringify(stage.EditObjectContainer.Object), ItemId: null, ClientLocale: 'en-US' })).json();
    assert.equal(reply.PageId, pageId);
    assert.deepEqual((await (await admin(path)).json()).EditObjectContainer.Object, stage.EditObjectContainer.Object);
    t.diagnostic('Stock GenericUI tabs and PageSave verified.');
  } else {
    const page = 'codec:V-E-libx264';
    // Some releases publish an empty list or a 500/503 while the encoder is initializing.
    const loaded = await eventually('the x264 parameter editor', async () => {
      const index = await owner.loadAdminState();
      if (!index.pages.some(p => p.value === page)) return;
      const state = await form(page);
      if (byId(state, 'ConstantRateFactor')?.kind === 'number') return state;
    });
    const raw = await (await admin(codecPath)).json();
    const preset = byId(loaded, 'Preset');
    assert.equal(preset.kind, 'select');
    assert.ok(preset.options.every(o => raw.Object.SupportedPresets.includes(o.value)));
    const otherPreset = preset.options.find(o => !o.disabled && o.value !== raw.Object.Preset);
    assert.ok(otherPreset);
    const original = raw.Object.ConstantRateFactor, changed = original === 24 ? 23 : 24;
    try {
      await admin(codecPath, 'POST', { ...raw.Object, Preset: otherPreset.value });
      if (loaded.editableFields.includes('ConstantRateFactor')) {
        const updated = await owner.saveAdminState({ ConstantRateFactor: changed }, loaded.baselineSnapshot);
        assert.equal(updated.values.ConstantRateFactor, changed);
        await assert.rejects(owner.saveAdminState({ ConstantRateFactor: original }, loaded.baselineSnapshot), /configuration-changed/);
        const concurrent = (await (await admin(codecPath)).json()).Object;
        await admin(codecPath, 'POST', { ...concurrent, ConstantRateFactor: original });
        await assert.rejects(owner.saveAdminState({ ConstantRateFactor: changed }, updated.baselineSnapshot), /configuration-changed/);
      } else {
        await assert.rejects(owner.saveAdminState({ ConstantRateFactor: changed }, loaded.baselineSnapshot), /forbidden/);
        const latest = (await (await admin(codecPath)).json()).Object;
        await admin(codecPath, 'POST', { ...latest, ConstantRateFactor: changed });
        assert.equal((await (await admin(codecPath)).json()).Object.ConstantRateFactor, changed);
      }
      assert.equal((await (await admin(codecPath)).json()).Object.Preset, otherPreset.value);
    } finally {
      const latest = (await (await admin(codecPath)).json()).Object;
      await admin(codecPath, 'POST', { ...latest, Preset: raw.Object.Preset, ConstantRateFactor: original });
    }
    // The full tone-map editor can still be initializing after x264 is ready.
    const tone = await eventually('the full tone-map editor', async () => {
      const state = await form('tone-mapping');
      if (!byId(state, '@availability')) return state;
      assert.deepEqual(state.editableFields, []);
    });
    const container = await (await admin(tonePath)).json();
    assert.equal(container.EditorRoot.FeatureRequiresPremiere, true);
    assert.deepEqual(tone.editableFields, []);
    // Test supported serialization without activating paid functionality.
    await admin(tonePath, 'POST', container.Object);
    assert.deepEqual((await (await admin(tonePath)).json()).Object, container.Object);
    t.diagnostic('Verified x264 parameters, distinct Object/DefaultObject, and unchanged Premiere tone-map round trip.');
  }

  const testPage = pluginPages.find(p => p.Name === 'TranscodingTests');
  if (process.env.SOURCE_EMBY_TEST_PLUGIN === '1') assert.ok(testPage, 'Expected the pinned official GenericUI fixture plugin');
  if (testPage) {
    const key = pluginKey(testPage);
    async function openSettings() {
      const state = await form(key);
      if (byId(state, 'KeepTranscodingResults')) return state;
      const button = fields(state).find(f => f.kind === 'danger-action' && isUiFieldVisible(f, state.values) && f.id.endsWith('SettingsButton'));
      assert.ok(button, 'Expected the server-declared Settings command');
      await owner.performAdminAction(button.id, {}, state.baselineSnapshot);
      return form(key);
    }
    const stage = await openSettings();
    const keep = 'KeepTranscodingResults', retention = byId(stage, 'Retention');
    assert.equal(byId(stage, keep)?.kind, 'switch');
    assert.ok(retention);
    assert.equal(isUiFieldVisible(retention, { ...stage.values, [keep]: true }), true);
    assert.equal(isUiFieldVisible(retention, { ...stage.values, [keep]: false }), false);
    const original = stage.values[keep];
    assert.equal(typeof original, 'boolean');
    if (stage.editableFields.includes(keep)) {
      try {
        await owner.saveAdminState({ [keep]: !original }, stage.baselineSnapshot);
        assert.equal((await openSettings()).values[keep], !original);
      } finally {
        const current = await openSettings();
        await owner.saveAdminState({ [keep]: original }, current.baselineSnapshot);
      }
    } else {
      await assert.rejects(owner.saveAdminState({ [keep]: !original }, stage.baselineSnapshot), /forbidden/);
      await owner.performAdminAction('@cancel', {}, stage.baselineSnapshot);
    }
    t.diagnostic('Verified a declared Settings command, dialog identity, and conditional Retention selector.');
  }
  assert.deepEqual(writes.filter(([slot]) => slot === 'reader'), [['reader', 'Users/AuthenticateByName']]);
  assert.deepEqual(directoryRequests, [
    ['owner', 'Environment/DirectoryContents', { path: '/transcode-check', includeFiles: false, includeDirectories: true }],
    ['owner', 'Environment/ValidatePath', { Path: '/transcode-check/temporary', ValidateWriteable: true }],
  ]);
  assert.ok(writes.every(([, path]) => ['Users/AuthenticateByName', 'UI/Command', 'Encoding/CodecParameters', 'System/Configuration/encoding',
    'Encoding/ImageExtractionToneMapParameters', 'Encoding/ImageExtractionToneMapParameters/Command',
    'Encoding/ImageExtractionToneMapParameters/SubOptions',
    'Environment/DirectoryContents', 'Environment/ValidatePath', started].includes(path)));
  assert.deepEqual(writes.filter(([, path]) => path === started), [['owner', started]]);
}
