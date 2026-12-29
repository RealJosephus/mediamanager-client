import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesBrowserRecord, readableBrowserPath } from '../../packages/plugin-sdk/src/browser-address.ts';
import { matchMediaLink, validatePluginManifest, createMemoryBackend, createScopedStorage, type SourceFetch, type WebEngineController, type WorkspacePlugin } from '../../packages/plugin-sdk/src/index.ts';
import { createWebEngine, type WebEngineTransport } from '../../packages/host-core/src/web-engine.ts';
import { languageScript } from '../../packages/host-core/src/web-languages.ts';
import { createScriptProfile } from '../../packages/host-core/src/web-scripts.ts';
import { compileViewportPolicy } from '../../packages/host-core/src/web-viewport.ts';
import { createPluginRuntimeRegistry } from '../../packages/host-core/src/index.ts';
import { portablePlugin } from '../../tools/portable-plugin.mjs';
import { sitePlayerSource } from '../../tools/viewport-player.mjs';

function environment(owner = 'web-browser') {
  const backend = createMemoryBackend();
  const storage = (slot: string) => createScopedStorage(backend, owner, slot);
  const pages = new Map<string, { url: string; popups: string[]; profile: string; crashed: boolean;
    certificate?: { id: string; host: string; reason: string } }>();
  const commands: Record<string, unknown>[] = [];
  const transport: WebEngineTransport = {
    storage, namedProfiles: true, privateProfiles: true,
    async clear(slot) { for (const key of await storage(slot).listKeys()) await storage(slot).delete(key); },
    async request<T>(command: Record<string, unknown>) {
      commands.push(command);
      if (command.operation === 'downloads') return [] as T;
      const id = command.tabId as string;
      if (command.operation === 'open') pages.set(id, { url: command.url as string,
        profile: (command.profile as { id: string }).id, popups: [], crashed: false });
      if (command.operation === 'read') {
        const page = pages.get(id)!;
        return { url: page.url, title: new URL(page.url).pathname, loading: !!page.certificate, certificate: page.certificate,
          canGoBack: false, canGoForward: false,
          crashed: page.crashed, popups: page.popups.splice(0) } as T;
      }
      if (command.operation === 'navigate') pages.get(id)!.url = command.url as string;
      if (command.operation === 'close') pages.delete(id);
      if (command.operation === 'hibernate') for (const [tabId, page] of pages) {
        if (page.profile !== command.profileId) pages.delete(tabId);
      }
      return undefined as T;
    },
  };
  return { backend, pages, commands, transport, storage };
}

test('only the host can answer a current certificate challenge and the lock stays off after approval', async () => {
  const { transport, pages, commands } = environment();
  const host = await createWebEngine(transport);
  const { controller } = host;
  assert.equal('decideCertificate' in controller, false);
  const { tabId } = await controller.openTab({ url: 'https://movie.example:8443/watch' });
  const page = pages.get(tabId)!;
  const challenge = { id: '1', host: 'movie.example:8443', reason: 'expired' };
  page.certificate = challenge;
  const { view } = await controller.readTab(tabId);
  assert.equal('certificate' in view, false);
  assert.equal(view.certificateWarning, true);
  assert.deepEqual(host.certificate(tabId), challenge);
  await assert.rejects(host.decideCertificate(tabId, 'stale', true));
  await host.decideCertificate(tabId, '1', true);
  assert.deepEqual(commands.at(-1), { operation: 'certificateDecision', tabId, id: '1', allow: true });
  await assert.rejects(host.decideCertificate(tabId, '1', true));
  delete page.certificate;
  assert.equal((await controller.readTab(tabId)).view.certificateWarning, true);
  await controller.navigateTab(tabId, 'https://other.example');
  assert.ok(!(await controller.readTab(tabId)).view.certificateWarning);
  page.certificate = { ...challenge, id: '2', host: 'other.example' };
  await controller.readTab(tabId);
  await controller.navigateTab(tabId, 'https://new.example');
  await assert.rejects(host.decideCertificate(tabId, '2', true));
  assert.equal(commands.filter(cmd => cmd.operation === 'certificateDecision').length, 1);
});

async function packaged(transport: WebEngineTransport, fetch?: SourceFetch, locale = 'en-US',
  formats: { formatLocale?: string; hourCycle?: 'h12' | 'h23' } = {}) {
  const program = await portablePlugin('packages/plugins/web-browser/manifest.json');
  assert.deepEqual(program.exports, ['openWorkspace']);
  const module: WorkspacePlugin = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
  const entry = { manifest: program.manifest, loadModule: async () => module };
  const id = program.manifest.id;
  const unavailable = createPluginRuntimeRegistry([entry]);
  assert.equal(unavailable.listPlugins('workspace')[0]?.eligible, false);
  await assert.rejects(unavailable.openWorkspace(id), /unsupported/);
  const { controller } = await createWebEngine(transport);
  const registry = createPluginRuntimeRegistry([entry], { scopedWebEngine: () => controller, locale, ...formats,
    scopedStorage: (_plugin, slot) => transport.storage(slot), fetchSource: fetch && (() => fetch),
    availableHostCapabilities: new Set(['webEngine']) });
  assert.equal(registry.listPlugins('workspace')[0]?.enabled, true);
  return { registry, session: await registry.openWorkspace(id), id };
}

test('Simplified Chinese uses Bing and offers optional local providers without replacing a saved choice', async () => {
  const { transport, commands } = environment();
  const { session } = await packaged(transport, undefined, 'zh-CN');
  const start = (await session.getSnapshot()).controls!.chrome!.omnibox!;
  assert.equal(start.searchEngine, 'Bing');
  assert.deepEqual(start.engines.map(item => item.label), ['DuckDuckGo', 'Google', 'Bing', '百度', '搜狗']);
  await session.executeAction('searchEngine', { name: '搜狗' });
  await session.executeAction('settings');
  await session.executeAction('languages', { tags: ['zh-CN', 'zh', 'zh-TW'] });
  await session.executeAction('go', { address: '春天 & 夏天' });
  const open = commands.findLast(item => item.operation === 'open');
  assert.equal(open?.acceptLanguage, 'zh-CN, zh;q=0.9, zh-TW;q=0.8');
  assert.equal(open?.url, 'https://www.sogou.com/web?query=' + encodeURIComponent('春天 & 夏天'));
  await session.dispose();
  const restored = await packaged(transport);
  assert.equal((await restored.session.getSnapshot()).controls?.chrome?.omnibox?.searchEngine, '搜狗');
  await restored.session.dispose();
});

test('settings reuse a local tab, restore the opener and apply startup preferences only on cold start', async () => {
  const { transport, pages } = environment();
  const { session, registry } = await packaged(transport);
  const profileId = 'default';
  const set = (key: string, value: string | boolean) => session.executeAction('preference', { key, value, profileId });
  try {
    const page = await session.executeAction('go', { address: 'https://example.org/a' });
    const settings = await session.executeAction('settings');
    assert.equal(settings.controls?.chrome?.activeSheet, 'settings');
    assert.equal((await session.executeAction('settings')).tabs.length, 2);
    assert.equal(pages.size, 1);
    await assert.rejects(set('home', 'https://user@example.com/'), /credentials/);
    await assert.rejects(set('startup', 'bad'));
    await set('home', 'https://example.org/start');
    await set('startup', 'home');
    await set('visits', false);
    await set('bookmarksBar', true);
    const returned = await session.executeAction('close', { tabId: settings.activeTabId });
    assert.equal(returned.activeTabId, page.activeTabId);
    assert.ok(returned.controls?.chrome?.reopenTab?.disabled);
    assert.equal((await session.getSnapshot()).history.length, 0);
    const privateTab = await session.executeAction('createProfile', { ephemeral: true });
    assert.equal(privateTab.controls?.chrome?.preferences?.bar.pressed, false);
    await assert.rejects(set('bookmarksBar', false), /Profile changed/);
    const back = await session.executeAction('profile', { id: profileId });
    assert.equal(back.tabs[0]?.url, 'https://example.org/a');
  } finally { await registry.disposeAll(); }
  const next = await packaged(transport);
  try {
    const snapshot = await next.session.getSnapshot();
    assert.equal(snapshot.tabs.length, 1);
    assert.equal(snapshot.tabs[0]?.url, 'https://example.org/start');
    assert.equal(snapshot.controls?.chrome?.preferences?.bar.pressed, true);
  } finally { await next.registry.disposeAll(); }
});

test('a startup group keeps order across launches, skips internal tabs and leaves the home button separate', async () => {
  const { transport, pages } = environment();
  const { session, registry } = await packaged(transport);
  const first = 'https://one.example/start', second = 'https://two.example/video';
  const profileId = 'default';
  const set = (key: string, value: string) => session.executeAction('preference', { profileId, key, value });
  const update = (operation: string, page?: string, value?: string) =>
    session.executeAction('startPages', { profileId, operation, page, value });
  try {
    await session.executeAction('go', { address: first });
    await session.executeAction('panel', { name: 'new' });
    await session.executeAction('settings');
    await set('home', 'https://elsewhere.example/');
    await set('startup', 'pages');
    await update('current');
    await assert.rejects(update('save', undefined, 'file:///local'));
    await assert.rejects(update('save', undefined, 'https://user:pass@movie.example'));
    await assert.rejects(update('save', undefined, first));
    await update('save', undefined, 'https://temporary.example/');
    await update('save', 'https://temporary.example/', second);
    await update('up', second);
    await update('save', undefined, 'https://unused.example/');
    const move = (operation: string, page: string, target: string) =>
      session.executeAction('startPages', { profileId, operation, page, target });
    await assert.rejects(move('down', second, 'https://missing.example/'));
    await assert.rejects(move('up', second, first));
    const moved = await move('down', second, 'https://unused.example/');
    const settings = moved.controls?.chrome?.preferences?.sections.flatMap(section => section.items);
    const startup = settings?.find(item => 'startup' in item);
    assert.deepEqual(startup?.startup.pages.map(page => page.url), [first, 'https://unused.example/', second]);
    await move('up', second, first);
    await update('remove', 'https://unused.example/');
    await set('startup', 'restore');
    await set('startup', 'pages');
  } finally { await registry.disposeAll(); }
  const reopened = await packaged(transport);
  try {
    const snapshot = await reopened.session.getSnapshot();
    assert.deepEqual(snapshot.tabs.map(tab => tab.url), [second, first]);
    assert.equal(snapshot.activeTabId, snapshot.tabs[0]!.tabId);
    assert.ok(snapshot.tabs[1]!.sleeping);
    assert.equal(snapshot.controls?.chrome?.tabs?.[1]?.label, 'one.example/start');
    assert.ok(snapshot.controls?.chrome?.tabs?.[1]?.statusLabel);
    assert.equal(pages.size, 1);
    const selected = await reopened.session.executeAction('select', { tabId: snapshot.tabs[1]!.tabId });
    assert.equal(selected.tabs[1]!.url, first);
    const home = await reopened.session.executeAction('home');
    assert.equal(home.tabs[1]!.url, 'https://elsewhere.example/');
    await reopened.session.executeAction('preference', { profileId, key: 'startup', value: 'new' });
  } finally { await reopened.registry.disposeAll(); }
  const blank = await packaged(transport);
  try { assert.deepEqual((await blank.session.getSnapshot()).tabs.map(tab => tab.url), ['about:blank']); }
  finally { await blank.registry.disposeAll(); }
});

test('browser paths keep escaped URL syntax, invalid bytes and invisible controls intact', () => {
  const suffix = '/%2F%3F%23%25%20%0A%00/%E2%80%AE/%FF?x=%26%3D';
  const url = new URL('https://video.example/世界/Été 03/Серия' + suffix).href;
  assert.equal(readableBrowserPath(url), 'https://video.example/世界/Été 03/Серия' + suffix.replace('%20', ' '));
  const row = { title: 'Ocean', url, folder: 'TV' };
  for (const term of ['世界', 'été 03', 'серия', 'tv', 'OCEAN', url]) assert.ok(matchesBrowserRecord(row, term));
  assert.ok(!matchesBrowserRecord(row, '世界/Été 04'));
});

test('bookmark edits return to the page or the original filtered folder and reject invalid addresses', async () => {
  const { transport } = environment();
  const { session, registry } = await packaged(transport);
  try {
    const url = 'https://example.org/a';
    await session.executeAction('go', { address: url });
    await session.executeAction('edit');
    await assert.rejects(session.executeAction('bookmark', { title: 'Film', url: 'bad' }), /web address/);
    const saved = await session.executeAction('bookmark', { title: 'Film', url, folder: 'Cinema' });
    assert.equal(saved.controls?.panel, undefined);
    const id = saved.bookmarks[0]!.id;
    await session.executeAction('panel', { name: 'bookmarks' });
    await session.executeAction('folder', { name: 'Cinema' });
    await session.executeAction('filter', { query: 'Film' });
    const background = await session.executeAction('background', { url, recordId: id });
    assert.equal(background.controls?.chrome?.tabs?.at(-1)?.label, 'Film');
    assert.equal(background.controls?.chrome?.activeSheet, 'bookmarks');
    assert.equal(background.searchQuery, 'Film');
    assert.ok(background.controls?.panel?.actions.some(action => action.label === 'Cinema' && action.pressed));
    const edit = await session.executeAction('edit', { id });
    assert.equal(edit.controls?.chrome?.back?.label, 'Back to bookmarks');
    const edited = await session.executeAction('bookmark', { title: 'Film 2', url, folder: 'Cinema' });
    assert.equal(edited.searchQuery, 'Film');
    assert.equal(edited.controls?.panel?.rows[0]?.title, 'Film 2');
    assert.ok(edited.controls?.panel?.actions.some(action => action.label === 'Cinema' && action.pressed));
    const removed = await session.executeAction('removeBookmark', { id });
    assert.equal(removed.bookmarks.length, 0);
    assert.ok(!removed.controls?.panel?.actions.some(action => action.id === 'folder'));
  } finally { await registry.disposeAll(); }
});

test('bookmark titles belong to the selected visit and reused folders keep their imported hierarchy', async () => {
  const { session, registry } = await packaged(environment().transport);
  try {
    const url = 'https://example.org/cinema';
    await session.executeAction('go', { address: url });
    const visit = (await session.getSnapshot()).history[0]!;
    await session.executeAction('go', { address: 'https://example.org/home' });
    const path = ['Watch / Listen', 'Weekend'];
    const { activeProfileId: profileId } = await session.executeAction('panel', { name: 'bookmarks' });
    await session.executeAction('importBookmarks', { profileId, items: [], folders: [{ path }] });
    const other = 'https://example.org/stage';
    const stale = await session.executeAction('edit', { url: other, recordId: visit.id });
    assert.equal(stale.controls?.panel?.forms?.[0]?.fields[0]?.value, other);
    const edit = await session.executeAction('edit', { url, recordId: visit.id });
    assert.equal(edit.controls?.panel?.forms?.[0]?.fields[0]?.value, '/cinema');
    const saved = await session.executeAction('bookmark', { title: visit.title, url, folder: path.join(' / ') });
    assert.deepEqual(saved.bookmarks[0]?.folderPath, path);
    await session.executeAction('edit', { id: saved.bookmarks[0]!.id });
    const moved = await session.executeAction('bookmark', { title: visit.title, url, folder: 'TV / Radio' });
    assert.equal(moved.bookmarks[0]?.folderPath, undefined);
  } finally { await registry.disposeAll(); }
});

test('adding a bookmark from history preserves the filtered visits on cancel and save', async () => {
  const { session, registry } = await packaged(environment().transport);
  try {
    const url = 'https://example.org/cinema';
    await session.executeAction('go', { address: url });
    const visits = (await session.getSnapshot()).history;
    await session.executeAction('panel', { name: 'history' });
    await session.executeAction('filter', { query: 'cinema' });
    const edit = await session.executeAction('edit', { url });
    const back = edit.controls!.chrome!.back!;
    const cancelled = await session.executeAction(back.id, back.payload);
    assert.equal(cancelled.controls?.chrome?.activeSheet, 'history');
    assert.equal(cancelled.searchQuery, 'cinema');
    await session.executeAction('edit', { url });
    const saved = await session.executeAction('bookmark', { title: 'Film', url });
    assert.equal(saved.controls?.chrome?.activeSheet, 'history');
    assert.equal(saved.searchQuery, 'cinema');
    assert.equal(saved.controls?.panel?.rows[0]?.key, visits[0]!.id);
    assert.equal(saved.bookmarks[0]?.url, url);
  } finally { await registry.disposeAll(); }
});

test('the packaged workspace localizes its own actions without translating profile names or interpolating their content', async () => {
  const { transport } = environment();
  const { session, registry } = await packaged(transport, undefined, 'es-AR');
  try {
    const start = await session.getSnapshot();
    assert.equal(start.controls?.chrome?.title, 'Navegador');
    assert.equal(start.controls?.panel?.title, 'Nueva pestaña');
    const title = 'History {name}';
    await session.executeAction('createProfile', { label: title });
    const panel = (await session.executeAction('panel', { name: 'profiles' })).controls?.panel;
    assert.equal(panel?.title, 'Perfiles');
    const profile = panel?.rows.find(row => row.title === title);
    const remove = profile?.actions.find(item => item.id === 'deleteProfile');
    assert.equal(remove?.label, 'Eliminar');
    assert.ok(remove?.confirmation?.includes(title));
  } finally { await registry.disposeAll(); }
});

test('a packaged workspace uses separate interface, date and clock preferences for its history', async () => {
  const { transport } = environment();
  const { session, registry } = await packaged(transport, undefined, 'en-US', { formatLocale: 'de-DE', hourCycle: 'h12' });
  try {
    await session.executeAction('go', { address: 'example.org/dates' });
    await session.getSnapshot();
    const snapshot = await session.executeAction('panel', { name: 'history' });
    assert.equal(snapshot.controls?.panel?.title, 'History');
    const visit = snapshot.history[0]!;
    const stamp = new Date(visit.visitedAt).toLocaleString('de-DE', { hourCycle: 'h12' });
    assert.equal(snapshot.controls?.panel?.rows[0]?.detail, stamp + ' · ' + visit.url);
  } finally { await registry.disposeAll(); }
});

test('a restricted workspace applies its site list to permissions, website data and native navigation reports', async () => {
  const { transport, pages, commands } = environment('independent-site');
  transport.viewportPolicy = await compileViewportPolicy([{ matches: ['https://video.example/*'] }], async () => '');
  const send = transport.request;
  transport.request = async <T>(command: Record<string, unknown>) => {
    if (command.operation === 'webDataSites') return { items: [
      'video.example', 'auth.example', 'video.example:443', 'video.example/other', 'video.example@other.example',
    ] } as T;
    return send<T>(command);
  };
  const fullscreen: string[] = [];
  transport.onFullscreen = id => fullscreen.push(id);
  const site = 'https://video.example', other = 'https://other.example';
  for (const siteScope of ['origin', 'domain', 'record'] as const) {
    transport.dataRemoval = { kinds: ['storage'], recent: [], bySite: ['storage'], siteScope };
    const { controller } = await createWebEngine(transport);
    commands.length = 0;
    await assert.rejects(controller.setSitePermissions('default', [{ origin: other, downloads: true, popups: true }]), /outside/);
    await assert.rejects(controller.clearWebData('default', { kind: 'storage', site: siteScope === 'record' ? 'other.example' : other }), /outside/);
    assert.equal(commands.length, 0);
    if (siteScope === 'record') assert.deepEqual(await controller.listWebDataSites('default'), ['video.example']);
    await controller.setSitePermissions('default', [{ origin: site, downloads: false, popups: false }]);
    await controller.clearWebData('default', { kind: 'storage', site: siteScope === 'record' ? 'video.example' : site });
    assert.deepEqual(commands.map(item => item.operation), ['setSitePermissions', 'clearWebData']);
  }
  const { controller } = await createWebEngine(transport);
  const tab = await controller.openTab({ url: site });
  const page = pages.get(tab.tabId)!;
  page.url = other;
  await assert.rejects(controller.readTab(tab.tabId), /outside/);
  assert.equal(fullscreen.length, 0);
  page.url = site;
  page.popups.push('about:blank', other, 'invalid', site + '/next');
  assert.deepEqual((await controller.readTab(tab.tabId)).popups, [site + '/next']);
  assert.deepEqual(fullscreen, [tab.tabId]);
});

test('a site runs without a browser plugin and cannot leave the declared origins', async () => {
  const program = await portablePlugin('packages/plugins/source-bilibili/manifest.json');
  const { manifest } = program;
  const id = manifest.id;
  const { transport, pages, commands, storage } = environment(id);
  const module: WorkspacePlugin = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
  const entry = { manifest, loadModule: async () => module,
    readTextAsset: async (name: string) => program.pageAssets.get(name)!.source };
  await assert.rejects(createPluginRuntimeRegistry([entry]).openWorkspace(id), /unsupported/);
  let controller: WebEngineController;
  const registry = createPluginRuntimeRegistry([entry], { scopedWebEngine: () => controller,
    scopedStorage: (_plugin, slot) => storage(slot), availableHostCapabilities: new Set(['webEngine']) });
  assert.equal(registry.listPlugins('workspace')[0]?.enabled, false);
  await assert.rejects(registry.readPluginTextAsset(id, 'theater.js'), /forbidden/);
  await registry.setPluginEnabled(id, true);
  await assert.rejects(registry.readPluginTextAsset(id, 'site.mjs'), /forbidden/);
  transport.viewportPolicy = await compileViewportPolicy(manifest.webMatches!, path => registry.readPluginTextAsset(id, path),
    undefined, 'en-US', sitePlayerSource);
  transport.webExtensions = true;
  assert.equal((await createWebEngine(transport)).controller.webExtensions, undefined);
  controller = (await createWebEngine(transport)).controller;
  for (const url of ['https://notbilibili.com/', 'https://b23.tv.example.org/', 'https://www.bilibili.com:8443/',
    'https://a.b23.tv/', 'http://www.bilibili.com/', 'https://name@www.bilibili.com/']) {
    await assert.rejects(controller.openTab({ url }));
  }
  assert.equal(commands.length, 0);
  const session = await registry.openWorkspace(id);
  const first = await session.getSnapshot();
  const tab = first.activeTabId!;
  assert.equal(first.activeProfileId, 'default');
  assert.equal(pages.get(tab)?.url, 'https://www.bilibili.com/');
  assert.deepEqual(commands[0]?.siteHosts, transport.viewportPolicy.hosts);
  assert.equal(commands[0]?.initialization, transport.viewportPolicy.initialization);
  assert.doesNotMatch(program.code, /data-mm-theater/);
  await assert.rejects(controller.navigateTab(tab, 'https://elsewhere.org/'), /outside/);
  await assert.rejects(session.executeAction('go', { query: 'https://bilibili.com.example.org/video/' }));
  await session.executeAction('go', { query: 'BV1xx411c7mD' });
  assert.equal(pages.get(tab)?.url, 'https://www.bilibili.com/video/BV1xx411c7mD/');
  await session.executeAction('go', { query: 'space & sky' });
  assert.equal(pages.get(tab)?.url, 'https://search.bilibili.com/all?keyword=space%20%26%20sky');
  pages.get(tab)!.popups.push('https://outside.org/', 'https://www.bilibili.com/video/av123/');
  await session.getSnapshot();
  assert.equal(pages.get(tab)?.url, 'https://www.bilibili.com/video/av123/');
  assert.equal(pages.size, 1);
  await session.executeAction('profiles');
  const named = await session.executeAction('create', { label: 'Second' });
  assert.notEqual(named.activeProfileId, 'default');
  assert.ok(!pages.has(tab));
  await session.executeAction('profiles');
  const ephemeral = await session.executeAction('private');
  assert.notEqual(ephemeral.activeProfileId, named.activeProfileId);
  assert.equal(await storage('default').get('profile'), named.activeProfileId);
  assert.ok(!(await storage('web-index').get('profiles'))?.includes(ephemeral.activeProfileId));
  await session.executeAction('profiles');
  const clear = transport.clear;
  transport.clear = async () => { throw Error('Interrupted'); };
  await assert.rejects(session.executeAction('delete', { id: named.activeProfileId }));
  assert.equal(await storage('default').get('profile'), null);
  const pending = (await session.executeAction('profiles')).controls?.panel?.rows.find(row => row.key === named.activeProfileId);
  assert.equal(pending?.actions.find(button => button.id === 'choose')?.disabled, true);
  assert.ok(pending?.actions.find(button => button.id === 'delete')?.confirmation);
  await assert.rejects(session.executeAction('choose', { id: named.activeProfileId }));
  transport.clear = clear;
  const after = await session.executeAction('delete', { id: named.activeProfileId });
  assert.equal(after.activeProfileId, ephemeral.activeProfileId);
  assert.equal(after.profiles.some(row => row.profileId === named.activeProfileId), false);
  await registry.setPluginEnabled(id, false);
  assert.equal(pages.size, 0);
  await assert.rejects(registry.openWorkspace(id), /forbidden/);
});

test('engine grants expire on disable and release both live and late-arriving renderers', async () => {
  const { transport, pages, commands } = environment();
  const send = transport.request;
  const finish = Promise.withResolvers<void>(), dropped = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const held = 'https://example.org/slow';
  transport.request = async <T>(command: Record<string, unknown>) => {
    if (command.url === held) { started.resolve(); await finish.promise; }
    const result = await send<T>(command);
    if (command.operation === 'close' && finishStarted) dropped.resolve();
    return result;
  };
  let finishStarted = false;
  const { controller } = await createWebEngine(transport);
  const active: WebEngineController[] = [];
  const manifest = { id: 'workspace', name: 'Workspace', version: '1.0.0', slot: 'workspace' as const,
    requiredHostCapabilities: ['webEngine' as const], entry: 'index.mjs' };
  const snapshot = { activeProfileId: 'default', profiles: [], tabs: [], bookmarks: [], history: [], downloads: [] };
  const plugin: WorkspacePlugin = { manifest, async openWorkspace(_, context) {
    assert.ok(context.webEngine);
    active.push(context.webEngine);
    return { async getSnapshot() { return snapshot; }, async executeAction() { return snapshot; }, async dispose() {} };
  } };
  const registry = createPluginRuntimeRegistry([{ manifest, async loadModule() { return plugin; } }], {
    scopedWebEngine: (owner, slot) => {
      assert.deepEqual([owner, slot], ['workspace', 'one']);
      return Object.assign({ privateMethod: () => {} }, controller);
    },
    availableHostCapabilities: new Set(['webEngine']),
  });
  await registry.openWorkspace('workspace', {}, 'one');
  const old = active[0]!;
  assert.ok(Object.isFrozen(old));
  assert.ok(!('privateMethod' in old));
  assert.ok(!('setFilterRules' in old));
  await old.openTab({ url: 'https://example.org/old' });
  const slow = assert.rejects(old.openTab({ url: held }), /forbidden/);
  await started.promise;
  await registry.setPluginEnabled('workspace', false);
  await slow;
  assert.equal(pages.size, 0);
  await registry.setPluginEnabled('workspace', true);
  await registry.openWorkspace('workspace', {}, 'one');
  const current = await active[1]!.openTab({ url: 'https://example.org/new' });
  const count = commands.length;
  await assert.rejects(old.closeTab(current.tabId), /forbidden/);
  await assert.rejects(old.setProfileValue('default', 'session', 'retired'), /forbidden/);
  assert.equal(commands.length, count);
  finishStarted = true;
  finish.resolve();
  await dropped.promise;
  assert.deepEqual([...pages.keys()], [current.tabId]);
  await registry.disposeAll();
  assert.equal(pages.size, 0);
});

test('standalone workspace follows SPA changes, remembers the opener and restores history after hibernation', async () => {
  const { transport, pages, commands } = environment();
  const { registry, session, id } = await packaged(transport);
  assert.equal(commands.length, 0);
  assert.equal((await session.getSnapshot()).controls?.panel?.title, 'New tab');
  const first = await session.executeAction('go', { address: 'example.org/start' });
  assert.equal(first.tabs[0]?.url, 'https://example.org/start');
  const parent = first.activeTabId!;
  await session.getSnapshot();
  pages.get(parent)!.url = 'https://example.org/spa';
  const after = await session.getSnapshot();
  assert.deepEqual(after.history.map(item => item.title), ['/spa', '/start']);
  assert.equal((await session.getSnapshot()).history.length, 2);
  assert.equal(after.tabs[0]?.canGoBack, true);
  pages.get(parent)!.popups.push('https://example.org/child');
  const popup = await session.getSnapshot();
  assert.equal(popup.tabs.length, 2);
  assert.equal(popup.tabs[1]?.parentTabId, parent);
  const child = popup.activeTabId!;
  pages.get(child)!.url = 'https://example.org/child#playing';
  await session.getSnapshot();
  pages.get(child)!.crashed = true;
  pages.get(child)!.url = 'about:blank';
  pages.get(child)!.popups.push('https://unrelated.example/');
  const failed = await session.getSnapshot();
  assert.equal(failed.controls?.panel?.title, 'Page stopped responding');
  assert.equal(failed.controls?.chrome?.activeSheet, 'recovery');
  assert.ok(failed.controls?.panel?.actions.some(action => action.label === 'Restore this page'));
  const recovered = await session.executeAction('select', { tabId: child });
  assert.notEqual(recovered.activeTabId, child);
  assert.equal(pages.size, 2);
  assert.equal(pages.get(recovered.activeTabId!)?.url, 'https://example.org/child#playing');
  assert.ok(pages.has(parent));
  assert.equal(recovered.tabs[1]?.parentTabId, parent);
  await session.executeAction('close', { tabId: recovered.activeTabId });
  const selected = await session.getSnapshot();
  assert.equal(selected.activeTabId, parent);
  await session.executeAction('edit');
  await session.executeAction('bookmark', { title: 'Saved', url: selected.tabs[0]?.url, folder: 'Film' });
  const other = await session.executeAction('createProfile', { label: 'Second' });
  assert.equal(pages.size, 0);
  assert.deepEqual(other.history, []);
  assert.deepEqual(other.bookmarks, []);
  const restored = await session.executeAction('profile', { id: 'default' });
  assert.equal(restored.bookmarks[0]?.folder, 'Film');
  assert.equal(restored.tabs[0]?.canGoBack, true);
  assert.equal((await session.executeAction('back')).tabs[0]?.url, 'https://example.org/start');
  assert.equal((await session.executeAction('forward')).tabs[0]?.url, 'https://example.org/spa');
  await session.getSnapshot();
  await session.executeAction('clearVisits', { site: 'example.org' });
  assert.equal((await session.getSnapshot()).history.length, 0);
  await registry.setPluginEnabled(id, false);
  assert.equal(pages.size, 0);
  await assert.rejects(session.getSnapshot(), /closed/);
  await assert.rejects(registry.openWorkspace(id), /forbidden/);
});

test('one new tab is always available without starting a renderer or overwriting the last closed page', async () => {
  const { transport, pages } = environment();
  const { session } = await packaged(transport);
  const initial = await session.getSnapshot();
  assert.deepEqual(initial.tabs.map(tab => tab.url), ['about:blank']);
  assert.equal(initial.tabs[0]!.tabId, initial.activeTabId);
  assert.equal(initial.controls?.chrome?.back, undefined);
  assert.equal(initial.controls?.chrome?.tabs?.[0]?.close.disabled, true);
  assert.equal(pages.size, 0);
  const page = await session.executeAction('go', { address: 'example.org/home' });
  assert.deepEqual(page.tabs.map(tab => tab.url), ['https://example.org/home']);
  const empty = await session.executeAction('close', { tabId: page.activeTabId });
  assert.equal(pages.size, 0);
  assert.equal(empty.controls?.chrome?.activeSheet, 'new');
  await session.executeAction('close', { tabId: empty.activeTabId });
  const restored = await session.executeAction('reopen');
  assert.deepEqual(restored.tabs.map(tab => tab.url), ['https://example.org/home']);
  assert.equal(pages.size, 1);
  await session.dispose();
});

test('a queued bookmark shortcut follows navigation in its tab without overwriting the previous page', async () => {
  const { session, registry } = await packaged(environment().transport);
  try {
    const url = 'https://example.org/one', address = 'https://example.org/two';
    await session.executeAction('go', { address: url });
    const saved = await session.executeAction('bookmark', { title: 'First', url });
    const command = saved.controls!.chrome!.bookmark!;
    await session.executeAction('go', { address });
    const edit = await session.executeAction(command.id, command.payload);
    const form = edit.controls!.panel!.forms![0]!;
    assert.equal(form.fields.find(field => field.name === 'url')?.value, address);
    assert.equal(form.remove, undefined);
    const second = await session.executeAction('bookmark', { title: 'Second', url: address });
    assert.deepEqual(second.bookmarks.map(row => row.url), [address, url]);
  } finally { await registry.disposeAll(); }
});

test('bookmark removal restores the original order and rejects stale or mismatched undo actions', async () => {
  const { session, registry } = await packaged(environment().transport);
  try {
    const { activeProfileId: profileId } = await session.executeAction('panel', { name: 'bookmarks' });
    const path = ['Films', 'Festival'];
    const items = ['First', 'Second', 'Third', 'Fourth'].map(title => ({ title, path, url: 'https://example.org/' + title }));
    const { bookmarks } = await session.executeAction('importBookmarks', { profileId, items, folders: [{ path }] });
    await session.executeAction('folder', { name: path.join(' / ') });
    const edit = await session.executeAction('edit', { id: bookmarks[1]!.id });
    const remove = edit.controls!.panel!.forms![0]!.remove!;
    const first = await session.executeAction(remove.id, remove.payload);
    assert.equal(first.controls?.chrome?.activeSheet, 'bookmarks');
    assert.ok(first.controls?.panel?.actions.some(action => action.id === 'folder' && action.pressed && action.payload?.name === path.join(' / ')));
    const stale = first.controls!.chrome!.bookmarkUndo!.action;
    const second = await session.executeAction('removeBookmark', { id: bookmarks[2]!.id });
    assert.equal(second.controls?.chrome?.historyUndo, undefined);
    const undo = second.controls!.chrome!.bookmarkUndo!.action;
    assert.equal((await session.executeAction(stale.id, stale.payload)).bookmarks.length, 2);
    assert.equal((await session.executeAction('undoVisits', undo.payload)).bookmarks.length, 2);
    assert.deepEqual((await session.executeAction(undo.id, undo.payload)).bookmarks, bookmarks);
    assert.deepEqual((await session.executeAction(undo.id, undo.payload)).bookmarks, bookmarks);
    const again = await session.executeAction(remove.id, remove.payload);
    const expired = again.controls!.chrome!.bookmarkUndo!.action;
    await session.executeAction('importBookmarks', { profileId, items: [items[1]], folders: [] });
    assert.equal((await session.executeAction(expired.id, expired.payload)).bookmarks.length, 4);
  } finally { await registry.disposeAll(); }
});

test('new tab controls stay stable under panels and history deletion can be undone only in its profile', async () => {
  const { session } = await packaged(environment().transport);
  await session.executeAction('go', { address: 'example.org/one' });
  const visits = (await session.getSnapshot()).history;
  assert.ok(visits.length);
  const page = await session.executeAction('panel', { name: 'new' });
  const overlay = await session.executeAction('panel', { name: 'bookmarks' });
  assert.deepEqual(overlay.controls?.chrome?.startPage, page.controls?.chrome?.startPage);
  assert.equal(overlay.controls?.primary?.key, page.controls?.primary?.key);
  await session.executeAction('panel');
  const deleted = await session.executeAction('removeVisit', { id: visits[0]!.id, suggestion: true });
  assert.equal(deleted.history.length, 0);
  const undo = deleted.controls!.chrome!.historyUndo!.action;
  assert.deepEqual((await session.executeAction(undo.id, undo.payload)).history, visits);
  const again = await session.executeAction('removeVisit', { id: visits[0]!.id });
  const stale = again.controls!.chrome!.historyUndo!.action;
  await session.executeAction('clearVisits');
  assert.equal((await session.executeAction(stale.id, stale.payload)).history.length, 0);
  const closed = await session.executeAction('close', { tabId: page.activeTabId });
  const forget = closed.controls!.chrome!.recentlyClosed!.items[0]!.remove!;
  assert.equal((await session.executeAction(forget.id, forget.payload)).controls?.chrome?.recentlyClosed, undefined);
  await session.dispose();
});

test('removing closed tabs is reversible in order until the list changes or history is cleared', async () => {
  const { transport } = environment();
  const { session } = await packaged(transport);
  const urls = ['one', 'two', 'three'].map(path => 'https://library.example:8443/show/' + path);
  for (const address of urls) {
    const opened = await session.executeAction('go', { address });
    await session.executeAction('close', { tabId: opened.activeTabId });
  }
  const initial = (await session.getSnapshot()).controls!.chrome!.recentlyClosed!;
  assert.deepEqual(initial.items.map(item => item.url), urls.slice().reverse());
  const [first, second, third] = initial.items.map(row => row.remove!);
  const deleted = await session.executeAction(second!.id, second!.payload);
  const stale = deleted.controls!.chrome!.closedTabUndo!.action;
  await session.executeAction(first!.id, first!.payload);
  const empty = await session.executeAction(third!.id, third!.payload);
  assert.equal(empty.controls!.chrome!.recentlyClosed, undefined);
  const undo = empty.controls!.chrome!.closedTabUndo!.action;
  assert.equal((await session.executeAction(stale.id, stale.payload)).controls!.chrome!.recentlyClosed, undefined);
  assert.equal((await session.executeAction('undoBookmarks', undo.payload)).controls!.chrome!.recentlyClosed, undefined);
  const restored = await session.executeAction(undo.id, undo.payload);
  assert.deepEqual(restored.controls!.chrome!.recentlyClosed, initial);
  assert.equal(restored.controls!.chrome!.closedTabUndo, undefined);
  assert.equal(restored.tabs[0]!.url, 'about:blank');
  await session.executeAction(second!.id, second!.payload);
  const reopened = await session.executeAction('reopen');
  assert.equal(reopened.controls!.chrome!.closedTabUndo, undefined);
  const last = await session.executeAction(third!.id, third!.payload);
  const cleared = last.controls!.chrome!.closedTabUndo!.action;
  await session.executeAction('clearVisits');
  assert.equal((await session.executeAction(cleared.id, cleared.payload)).controls!.chrome!.recentlyClosed, undefined);
  await session.dispose();
});

test('recently closed tabs support selective and lazy bulk restore including the singleton Settings tab', async () => {
  const { transport, pages } = environment();
  const { session } = await packaged(transport);
  const a = await session.executeAction('go', { address: 'example.org/home' });
  const b = await session.executeAction('background', { url: 'https://library.example/show' });
  const c = await session.executeAction('background', { url: 'https://cinema.example/watch' });
  const settings = await session.executeAction('settings');
  await session.executeAction('close', { tabId: settings.activeTabId });
  await session.executeAction('close', { tabId: b.tabs[1]!.tabId });
  const closed = await session.executeAction('close', { tabId: c.tabs[2]!.tabId });
  const recent = closed.controls!.chrome!.recentlyClosed!;
  assert.deepEqual(recent.items.map(row => row.restore.label), ['cinema.example', 'library.example', 'Settings']);
  const choose = recent.items[1]!.restore;
  const picked = await session.executeAction(choose.id, choose.payload);
  assert.equal(picked.tabs.find(item => item.tabId === picked.activeTabId)?.url, 'https://library.example/show');
  assert.equal((await session.executeAction(choose.id, choose.payload)).tabs.length, 2);
  await session.executeAction('close', { tabId: picked.activeTabId });
  const all = (await session.getSnapshot()).controls!.chrome!.recentlyClosed!.restoreAll!;
  const restored = await session.executeAction(all.id, all.payload);
  assert.equal(restored.controls!.chrome!.recentlyClosed, undefined);
  assert.equal(restored.tabs[0]!.tabId, a.activeTabId);
  assert.equal(restored.tabs.length, 4);
  assert.ok(restored.tabs.find(item => item.url === 'https://cinema.example/watch')?.sleeping);
  assert.equal(pages.size, 2);
  assert.equal((await session.executeAction('settings')).tabs.length, 4);
  await session.dispose();
});

test('background links stay in click order and a new tab restores its position and history only in its profile', async () => {
  const { transport, pages } = environment();
  const { session } = await packaged(transport);
  const first = await session.executeAction('go', { address: 'example.org/home' }), opener = first.activeTabId!;
  await session.executeAction('background', { url: 'https://example.org/older' });
  const second = await session.executeAction('background', { url: 'https://example.org/newer' });
  assert.equal(second.activeTabId, opener);
  assert.deepEqual(second.tabs.map(tab => new URL(tab.url).pathname), ['/home', '/older', '/newer']);
  const start = await session.executeAction('panel', { name: 'new' });
  assert.equal(start.tabs[3]!.tabId, start.activeTabId);
  assert.equal(start.controls?.chrome?.activeSheet, 'new');
  assert.equal(pages.size, 3);
  const opened = await session.executeAction('go', { address: 'example.org/one' });
  assert.equal(opened.tabs.length, 4);
  await session.getSnapshot();
  pages.get(opened.activeTabId!)!.url = 'https://example.org/two';
  await session.getSnapshot();
  const closed = await session.executeAction('close', { tabId: opened.activeTabId });
  assert.equal(closed.activeTabId, opener);
  const other = await session.executeAction('createProfile', { label: 'Guest' });
  assert.equal(other.controls?.chrome?.reopenTab?.disabled, true);
  await session.executeAction('profile', { id: 'default' });
  const restored = await session.executeAction('reopen');
  assert.equal(restored.tabs[3]!.tabId, restored.activeTabId);
  assert.equal(restored.tabs[3]!.url, 'https://example.org/two');
  assert.equal(restored.controls?.chrome?.reopenTab?.disabled, true);
  const previous = await session.executeAction('back');
  assert.equal(previous.tabs[3]!.url, 'https://example.org/one');
  await session.dispose();
});

test('a background restore retains its navigation stack and leaves the current page and Find untouched', async () => {
  const { transport, pages } = environment();
  const { session } = await packaged(transport);
  const start = await session.executeAction('go', { address: 'example.org/home' });
  const tab = await session.executeAction('go', { address: 'example.org/one', newTab: true });
  await session.getSnapshot();
  pages.get(tab.activeTabId!)!.url = 'https://example.org/two';
  await session.getSnapshot();
  const closed = await session.executeAction('close', { tabId: tab.activeTabId });
  const restore = closed.controls!.chrome!.recentlyClosed!.items[0]!.restore;
  await session.executeAction('find');
  await session.executeAction('match', { text: 'track' });
  const reopened = await session.executeAction('reopenBackground', restore.payload);
  assert.equal(reopened.activeTabId, start.activeTabId);
  assert.equal(reopened.controls?.chrome?.findBar?.query, 'track');
  assert.equal(reopened.controls?.chrome?.recentlyClosed, undefined);
  assert.equal(reopened.tabs[1]!.sleeping, true);
  assert.equal(pages.size, 1);
  assert.equal((await session.executeAction('reopenBackground', restore.payload)).tabs.length, 2);
  const selected = await session.executeAction('select', { tabId: reopened.tabs[1]!.tabId });
  assert.equal(selected.tabs[1]!.url, 'https://example.org/two');
  assert.equal((await session.executeAction('back')).tabs[1]!.url, 'https://example.org/one');
  await session.dispose();
});

test('duplicating a tab forks its back and forward history without replaying the other pages', async () => {
  const { transport, pages, commands } = environment();
  const { session, registry } = await packaged(transport);
  try {
    const urls = ['one', 'two', 'three'].map(path => 'https://example.org/' + path);
    for (const address of urls) {
      await session.executeAction('go', { address });
      await session.getSnapshot();
    }
    const first = await session.executeAction('back');
    const original = first.activeTabId!;
    const count = commands.length;
    const copy = await session.executeAction('duplicateTab', { tabId: original });
    assert.deepEqual(commands.slice(count).filter(c => c.operation === 'open').map(c => c.url), [urls[1]]);
    assert.equal(copy.tabs[1]?.canGoBack, true);
    assert.equal(copy.tabs[1]?.canGoForward, true);
    assert.equal((await session.executeAction('forward')).tabs[1]?.url, urls[2]);
    await session.executeAction('back');
    await session.executeAction('go', { address: 'example.org/different' });
    await session.getSnapshot();
    assert.equal(pages.get(original)?.url, urls[1]);
    await session.executeAction('select', { tabId: original });
    assert.equal((await session.executeAction('forward')).tabs[0]?.url, urls[2]);
  } finally { await registry.disposeAll(); }
});

test('a late Find edit cannot search another tab, a replacement document or a closed bar', async () => {
  const { transport, pages, commands } = environment();
  const { session, registry } = await packaged(transport);
  try {
    const first = await session.executeAction('go', { address: 'example.org/first' });
    await session.getSnapshot();
    const submit = (await session.executeAction('find')).controls!.tools!.submit;
    const edit = (text: string) => session.executeAction(submit.id, { ...submit.payload, text });
    const searches = () => commands.filter(command => command.operation === 'find');
    const second = await session.executeAction('go', { address: 'example.org/second', newTab: true });
    await session.executeAction('find');
    await session.executeAction('match', { text: 'second query' });
    assert.equal((await edit('first query')).controls?.chrome?.findBar?.query, 'second query');
    assert.equal(searches().length, 1);
    await session.executeAction('select', { tabId: first.activeTabId });
    await session.getSnapshot();
    assert.equal(searches().at(-1)?.tabId, first.activeTabId);
    assert.equal(searches().at(-1)?.text, 'first query');
    await session.executeAction('select', { tabId: second.activeTabId });
    await edit('stale query');
    pages.get(first.activeTabId!)!.url = 'https://example.org/replacement';
    await session.executeAction('select', { tabId: first.activeTabId });
    assert.equal((await session.getSnapshot()).controls?.chrome?.findBar?.open, false);
    assert.equal((await edit('closed query')).controls?.chrome?.findBar?.open, false);
    assert.equal(searches().length, 2);
  } finally { await registry.disposeAll(); }
});

test('the tab switcher survives a close and a background link leaves Find in place', async () => {
  const { session, registry } = await packaged(environment().transport);
  try {
    const first = await session.executeAction('go', { address: 'example.org/home' });
    await session.getSnapshot();
    await session.executeAction('find');
    await session.executeAction('match', { text: 'track' });
    const linked = await session.executeAction('background', { url: 'https://example.org/album' });
    assert.equal(linked.controls?.chrome?.findBar?.query, 'track');
    const cleared = await session.executeAction('close', { tabId: linked.tabs[1]!.tabId });
    assert.equal(cleared.controls?.chrome?.findBar?.open, true);
    const child = await session.executeAction('go', { address: 'movie trailer', newTab: true });
    assert.equal(child.tabs[1]?.url, 'https://duckduckgo.com/?q=movie%20trailer');
    await session.executeAction('panel', { name: 'tabs' });
    const remaining = await session.executeAction('close', { tabId: child.activeTabId });
    assert.equal(remaining.activeTabId, first.activeTabId);
    assert.equal(remaining.controls?.chrome?.activeSheet, 'tabs');
  } finally { await registry.disposeAll(); }
});

test('moving a tab preserves its live view, opener, selection and position across sessions', async () => {
  const { transport, pages, commands } = environment();
  const { session, registry } = await packaged(transport);
  const first = await session.executeAction('go', { address: 'example.org/home' });
  const opened = await session.executeAction('background', { url: 'https://example.org/next' });
  const tabId = opened.tabs[1]!.tabId, targetId = first.activeTabId!;
  const initial = pages.get(tabId);
  const calls = commands.length;
  const moved = await session.executeAction('moveTab', { tabId, targetId });
  assert.equal(moved.activeTabId, targetId);
  assert.equal(moved.tabs[0]!.tabId, tabId);
  assert.equal(moved.tabs[0]!.parentTabId, targetId);
  assert.equal(pages.get(tabId), initial);
  assert.equal(moved.controls!.chrome!.tabs![0]!.status, 'ready');
  assert.ok(!commands.slice(calls).some(call => ['open', 'close', 'navigate'].includes(String(call.operation))));
  await assert.rejects(session.executeAction('moveTab', { tabId, targetId: 'stale' }));
  await registry.disposeAll();
  const restored = await packaged(transport);
  try {
    const state = await restored.session.getSnapshot();
    assert.deepEqual(state.tabs.map(tab => new URL(tab.url).pathname), ['/next', '/home']);
    const copy = await restored.session.executeAction('duplicateTab', { tabId: state.tabs[0]!.tabId });
    assert.equal(copy.tabs[1]!.url, state.tabs[0]!.url);
    assert.equal(copy.activeTabId, copy.tabs[1]!.tabId);
    assert.notEqual(copy.activeTabId, copy.tabs[0]!.tabId);
    assert.equal(copy.tabs[0]!.sleeping, true);
    const blank = await restored.session.executeAction('panel', { name: 'new', after: copy.tabs[0]!.tabId });
    assert.equal(blank.tabs[1]!.tabId, blank.activeTabId);
    await assert.rejects(restored.session.executeAction('duplicateTab', { tabId: blank.activeTabId }));
  } finally { await restored.registry.disposeAll(); }
});

test('filter exceptions commit in profile order even if the initiating tab closes or storage fails', { timeout: 5000 }, async t => {
  for (const fail of [false, true]) {
    const { transport, storage, commands } = environment();
    const writing = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    t.after(() => finish.resolve());
    const key = '@host/filter-exceptions';
    let first = true;
    transport.storage = slot => {
      const store = storage(slot);
      if (slot !== 'web-default') return store;
      return { ...store, async set(name, value) {
        if (name === key && first) {
          first = false;
          writing.resolve();
          await finish.promise;
          if (fail) throw Error('Filter storage unavailable');
        }
        await store.set(name, value);
      } };
    };
    const { controller: api } = await createWebEngine(transport);
    await assert.rejects(api.setProfileValue('default', key, '[]'), /profile key/);
    const a = await api.openTab({ url: 'https://a.example/page' });
    const b = await api.openTab({ url: 'https://b.example/page' });
    const sibling = await api.openTab({ url: 'https://a.example/other' });
    const change = assert.rejects(api.setDomainShields!(a.tabId, { adblockPaused: true }),
      fail ? /storage unavailable/ : /viewport has closed/);
    await writing.promise;
    const next = api.setDomainShields!(b.tabId, { adblockPaused: true });
    const other = 'e'.repeat(32);
    await api.ensureProfile(other, { label: 'Independent' });
    const independent = await api.openTab({ profileId: other, url: b.url });
    assert.equal(independent.adblockPaused, false);
    await api.closeTab(a.tabId);
    finish.resolve();
    await change;
    assert.equal((await next).adblockPaused, true);
    assert.equal((await api.readTab(sibling.tabId)).view.adblockPaused, !fail);
    const hosts = fail ? ['b.example'] : ['a.example', 'b.example'];
    assert.deepEqual(commands.filter(row => row.operation === 'setFilterExceptions').map(row => row.hosts),
      fail ? [['a.example'], [], hosts] : [['a.example'], hosts]);
    assert.equal(await storage('web-default').get(key), JSON.stringify(hosts));
    const { controller: reopened } = await createWebEngine(transport);
    assert.equal((await reopened.openTab({ url: a.url })).adblockPaused, !fail);
    assert.equal((await reopened.openTab({ url: b.url })).adblockPaused, true);
  }
});

test('removing a profile retires active and waiting site changes before its name can be reused', { timeout: 5000 }, async t => {
  const { transport, commands } = environment();
  const request = transport.request, writing = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  t.after(() => finish.resolve());
  transport.request = async <T>(command: Record<string, unknown>) => {
    if (command.operation === 'setFilterExceptions') { writing.resolve(); await finish.promise; }
    return request<T>(command);
  };
  const { controller: api } = await createWebEngine(transport);
  const profileId = 'c'.repeat(32);
  await api.ensureProfile(profileId, { label: 'Before' });
  const a = await api.openTab({ profileId, url: 'https://a.example' });
  const b = await api.openTab({ profileId, url: 'https://b.example' });
  const first = assert.rejects(api.setDomainShields!(a.tabId, { adblockPaused: true }), /closed/);
  await writing.promise;
  const second = assert.rejects(api.setDomainShields!(b.tabId, { adblockPaused: true }), /closed|aborted/);
  const removal = api.deleteProfile(profileId);
  finish.resolve();
  await Promise.all([first, second, removal]);
  assert.deepEqual(commands.filter(item => item.operation === 'setFilterExceptions').map(item => item.hosts), [['a.example']]);
  await api.ensureProfile(profileId, { label: 'After' });
  for (const { url } of [a, b]) assert.equal((await api.openTab({ profileId, url })).adblockPaused, false);
});

test('optional subscriptions survive a bad refresh and restore before the first navigation', async () => {
  const { transport, storage, commands } = environment();
  const key = 'filter-subscriptions-v1';
  const preferences = JSON.stringify({ settings: { enabled: true, excluded: ['adguard'] } });
  await storage('default').set(key, preferences);
  const send = transport.request;
  const calls: string[] = [];
  let body = '! Title: EasyList\n||ads.example.org^$script';
  const fetchText: SourceFetch = async input => {
    calls.push(String(input));
    return new Response(body);
  };
  transport.request = async <T>(command: Record<string, unknown>) => {
    if (command.operation === 'setFilterRules') {
      commands.push(command);
      if (String(command.text).includes('reject.example')) throw Error('Compilation failed');
      return { ruleCount: command.text ? 1 : 0 } as T;
    }
    return send<T>(command);
  };
  const { session } = await packaged(transport, fetchText);
  await session.executeAction('go', { address: 'video.example.org' });
  await session.executeAction('panel', { name: 'filters' });
  assert.equal(calls.length, 0);
  const subscribed = await session.executeAction('subscription', { id: 'easylist' });
  assert.match(subscribed.controls!.panel!.title, /1 rule/);
  assert.deepEqual(calls, ['https://easylist.to/easylist/easylist.txt']);
  const cached = await storage('default').get(key);
  assert.ok(cached);
  body = '<html>offline</html>';
  await assert.rejects(session.executeAction('subscription'), { name: 'WorkspaceMessage', message: /Invalid response/ });
  body = '! Title: EasyList\n||reject.example^';
  await assert.rejects(session.executeAction('subscription'), /Compilation failed/);
  const afterFailure = (await session.getSnapshot()).controls!.panel!;
  assert.doesNotMatch(JSON.stringify(afterFailure), /Compilation failed/);
  assert.match(JSON.stringify(afterFailure), /Could not update filters/);
  assert.equal(await storage('default').get(key), cached);
  const page = await session.executeAction('panel', {});
  const toggle = page.controls!.chrome!.siteActions!.find(button => button.id === 'toggleFilter')!;
  assert.equal(toggle.label, 'Block ads on this site');
  assert.equal(toggle.pressed, true);
  const paused = await session.executeAction(toggle.id, toggle.payload);
  assert.equal(paused.controls!.chrome!.siteActions!.find(button => button.id === 'toggleFilter')!.pressed, false);
  assert.equal(paused.tabs[0]!.adblockPaused, true);
  assert.deepEqual(commands.at(-2)?.hosts, ['video.example.org']);
  assert.equal(commands.at(-1)?.operation, 'reload');
  await session.dispose();
  commands.length = 0;
  const restored = await packaged(transport, fetchText);
  assert.deepEqual(commands.slice(0, 3).map(item => item.operation), ['setFilterRules', 'setFilterExceptions', 'open']);
  assert.equal((await restored.session.getSnapshot()).tabs[0]?.adblockPaused, true);
  await restored.session.executeAction('createProfile', { ephemeral: true });
  const other = await restored.session.executeAction('go', { address: 'video.example.org' });
  assert.equal(other.tabs[0]?.adblockPaused, false);
  await restored.session.executeAction('panel', { name: 'filters' });
  await restored.session.executeAction('subscription', { id: 'easylist', remove: true });
  assert.equal(commands.at(-1)?.text, '');
  assert.equal(await storage('default').get(key), preferences);
  await restored.session.dispose();
});

test('site restrictions precede tab restore, apply to the exact origin and stay in the selected profile', async () => {
  const { transport, pages, storage, commands } = environment();
  const { session } = await packaged(transport);
  const origin = 'https://example.org:9443';
  const first = await session.executeAction('go', { address: origin + '/film' });
  const menu = await session.executeAction('panel', { name: 'permissions' });
  const permissions = menu.controls!.panel!.rows[0]!;
  assert.equal(permissions.title, origin);
  for (const action of permissions.actions) await session.executeAction(action.id, action.payload);
  assert.deepEqual(JSON.parse((await storage('web-default').get('permissions'))!), [{ origin, popups: false, downloads: false }]);
  await session.executeAction('panel', {});
  const page = pages.get(first.activeTabId!)!;
  page.popups.push('https://other.example/');
  assert.equal((await session.getSnapshot()).tabs.length, 1);
  page.url = 'https://example.org/other';
  page.popups.push('https://other.example/');
  assert.equal((await session.getSnapshot()).tabs.length, 2);
  await session.executeAction('createProfile', { ephemeral: true });
  const privatePanel = await session.executeAction('panel', { name: 'permissions' });
  assert.equal(privatePanel.controls!.panel!.rows.length, 0);
  await session.dispose();
  commands.length = 0;
  const { session: restored } = await packaged(transport);
  assert.equal(commands[0]?.operation, 'setSitePermissions');
  assert.equal(commands[1]?.operation, 'open');
  const actions = (await restored.executeAction('panel', { name: 'permissions' })).controls!.panel!.rows;
  const reset = actions.find(row => row.title === origin)!.actions.find(a => a.payload?.name === 'reset')!;
  await restored.executeAction(reset.id, reset.payload);
  assert.deepEqual(commands.at(-1)?.permissions, []);
  await restored.dispose();
});

test('a context menu uses the last trusted hit once and cannot promote privileged addresses', async () => {
  const { transport, pages } = environment();
  const send = transport.request;
  let hit: { link: string; media: string } | undefined;
  transport.request = async <T>(command: Record<string, unknown>) => {
    const result = await send<T>(command);
    if (command.operation !== 'read' || !hit) return result;
    const menu = hit;
    hit = undefined;
    return { ...result, contextMenu: menu };
  };
  const { session } = await packaged(transport);
  const parent = await session.executeAction('go', { address: 'example.org/page' });
  hit = { link: 'https://example.org/detail', media: 'https://tauri.localhost/private' };
  const menu = (await session.getSnapshot()).controls!.panel!;
  assert.equal(menu.title, 'Page actions');
  assert.deepEqual(menu.rows.map(row => row.title), ['Link']);
  const link = menu.rows[0]!;
  assert.equal(link.actions.find(action => action.copyAddress)?.copyAddress, 'https://example.org/detail');
  const edit = link.actions.find(action => action.id === 'edit')!;
  const form = (await session.executeAction(edit.id, edit.payload)).controls!.panel!.forms![0]!;
  assert.equal(form.fields.find(field => field.name === 'url')?.value, 'https://example.org/detail');
  await session.executeAction('panel', {});
  assert.equal((await session.getSnapshot()).controls?.panel, undefined);
  const open = link.actions.find(action => action.id === 'background')!;
  const child = await session.executeAction(open.id, open.payload);
  assert.equal(child.tabs[1]?.parentTabId, parent.activeTabId);
  assert.equal(child.activeTabId, parent.activeTabId);
  assert.equal(pages.get(child.tabs[1]!.tabId)?.url, 'https://example.org/detail');
  const incognito = link.actions.find(action => action.id === 'private')!;
  const isolated = await session.executeAction(incognito.id, incognito.payload);
  assert.notEqual(isolated.activeProfileId, parent.activeProfileId);
  assert.equal(isolated.tabs[0]?.parentTabId, undefined);
  assert.equal(pages.get(isolated.activeTabId!)?.url, 'https://example.org/detail');
  await session.dispose();
});

test('a separate incognito window never opens the normal session or writes navigation into it', async () => {
  const { transport, pages, storage } = environment();
  const regular = await packaged(transport);
  await regular.session.executeAction('go', { address: 'https://movie.example/' });
  await regular.session.dispose();
  const before = await storage('web-default').get('session');
  const { session } = await packaged({ ...transport, privateWindow: true });
  const blank = await session.getSnapshot();
  assert.equal(pages.size, 0);
  assert.deepEqual(blank.profiles.map(row => row.ephemeral), [true]);
  assert.equal(blank.tabs[0]!.url, 'about:blank');
  await session.executeAction('go', { address: 'https://private.example/' });
  await assert.rejects(session.executeAction('profile', { id: 'default' }));
  await session.dispose();
  assert.equal(await storage('web-default').get('session'), before);
  assert.deepEqual(await storage('web-' + blank.activeProfileId).listKeys(), []);
});

test('a third-party browser in a private process cannot mount or inspect persisted profiles', async () => {
  const id = 'independent-browser', profileId = 'c'.repeat(32);
  const { transport, pages, storage, commands } = environment(id);
  const persisted = await createWebEngine(transport);
  await persisted.controller.ensureProfile(profileId, { label: 'Private family account' });
  await persisted.controller.setProfileValue(profileId, 'history', 'personal');
  await storage('default').set('ordinary', 'saved');
  await storage('default').set('website-languages', '["fr-FR"]');
  const { controller } = await createWebEngine({ ...transport, privateWindow: true, webExtensions: true,
    storage() { throw Error('A private process touched the profile index'); },
    async clear() { throw Error('A private process attempted persistent cleanup'); },
  });
  const registry = createPluginRuntimeRegistry([{
    manifest: { id, slot: 'workspace', entry: 'index.mjs', name: 'Other browser', version: '1.0.0', requiredHostCapabilities: ['webEngine'] },
    async loadModule() {
      return { async openWorkspace(_values, context) {
        const api = context.webEngine!;
        assert.ok(api.privateWindow);
        assert.equal(api.namedProfiles, false);
        assert.equal(api.webExtensions, undefined);
        assert.deepEqual(await api.listProfiles(), []);
        await assert.rejects(api.ensureProfile(profileId, { label: 'Reopen' }), /private/);
        await assert.rejects(api.setProfileValue('default', 'history', 'replace'));
        await assert.rejects(api.getProfileValue(profileId, 'history'));
        await assert.rejects(api.listDownloads(profileId));
        await assert.rejects(api.deleteProfile(profileId));
        await assert.rejects(api.openTab({ url: 'https://example.org/' }));
        assert.equal(commands.length, 0);
        assert.deepEqual(await context.storage.listKeys(), []);
        assert.equal(await context.storage.get('ordinary'), null);
        await context.storage.set('ordinary', 'temporary');
        assert.equal(await context.storage.get('ordinary'), 'temporary');
        assert.deepEqual((await api.browserLanguages!()).tags, ['fr-FR']);
        await api.browserLanguages!(['es-ES']);
        assert.deepEqual((await api.browserLanguages!()).tags, ['es-ES']);
        // A provider may choose the ID of an existing named profile. It still
        // gets a fresh partition in this process and no data from the namesake.
        await api.ensureProfile(profileId, { ephemeral: true, label: 'Only this window' });
        assert.equal(await api.getProfileValue(profileId, 'history'), null);
        await api.setProfileValue(profileId, 'history', 'this session');
        const tab = await api.openTab({ profileId, url: 'https://example.org/' });
        assert.ok(pages.has(tab.tabId));
        assert.deepEqual(commands.find(item => item.operation === 'open')?.profile, { id: profileId, ephemeral: true });
        await api.deleteProfile(profileId);
        await assert.rejects(api.getProfileValue(profileId, 'history'));
        throw Error('End of private session');
      } };
    },
  }], { availableHostCapabilities: new Set(['webEngine']), scopedWebEngine: () => controller,
    scopedStorage: (_plugin, slot) => storage(slot) });
  await assert.rejects(registry.openWorkspace(id), /End of private session/);
  await registry.disposeAll();
  assert.equal(await storage('default').get('ordinary'), 'saved');
  assert.equal(await storage('default').get('website-languages'), '["fr-FR"]');
  assert.equal(await persisted.controller.getProfileValue(profileId, 'history'), 'personal');
});

test('a late native open cannot revive retired profiles or disabled script grants', { timeout: 5000 }, async t => {
  for (const change of ['hibernate', 'disable'] as const) {
    const { transport, pages } = environment();
    const request = transport.request, starting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    t.after(() => finish.resolve());
    const life = new AbortController();
    t.after(() => life.abort());
    transport.documentScripts = (profile, store) => createScriptProfile(profile, store, {
      signal: life.signal, async confirm() { return true; }, async exchange() { throw Error('Unexpected request'); },
      async *http() { throw Error('Unexpected request'); },
    });
    transport.request = async <T>(command: Record<string, unknown>) => {
      if (command.operation === 'open') { starting.resolve(); await finish.promise; }
      return request<T>(command);
    };
    const { controller: api } = await createWebEngine(transport);
    const other = 'a'.repeat(32);
    await api.ensureProfile(other, { label: 'Second' });
    const script = await api.registerUserscript!('default', {
      code: '// ==UserScript==\n// @name Page marker\n// @match https://example.org/*\n// @grant GM.getValue\n// ==/UserScript==\nvoid GM.getValue("key");',
    });
    const url = 'https://example.org/watch';
    const pending = api.openTab({ url });
    await starting.promise;
    if (change === 'hibernate') await api.hibernateInactiveProfiles(other);
    else await api.setUserscriptEnabled!('default', script.id, false);
    finish.resolve();
    await assert.rejects(pending, change === 'hibernate' ? /hibernated/ : /configuration changed/);
    assert.equal(pages.size, 0);
    const next = await api.openTab({ url, profileId: change === 'hibernate' ? other : 'default' });
    assert.equal(next.activeScriptCount, 0);
    assert.deepEqual([...pages.keys()], [next.tabId]);
    await api.closeTab(next.tabId);
  }
});

test('history and reload retire document state before native acknowledgement while find keeps the current page', { timeout: 5000 }, async t => {
  for (const action of ['back', 'forward', 'reload', 'stop'] as const) {
    const { transport, commands } = environment();
    const media = 'https://cdn.example/movie.mp4', closed: string[] = [];
    const request = transport.request, sent = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    t.after(() => finish.resolve());
    transport.downloadTargets = 'http';
    transport.frames = { initialization: '', async inspect() { return { status: 'available', mediaKey: 'before' }; },
      async select() { return { active: true, protectedContentBypassed: false }; }, close(id) { closed.push(id); } };
    transport.request = async <T>(command: Record<string, unknown>) => {
      if (command.operation === action) { sent.resolve(); await finish.promise; }
      const state = await request<T>(command);
      return command.operation === 'read' ? { ...state, contextMenu: { media } } : state;
    };
    const host = await createWebEngine(transport), api = host.controller;
    const { tabId } = await api.openTab({ url: 'https://watch.example/old' });
    await host.present(tabId, { x: 0, y: 0, width: 400, height: 600 });
    assert.equal((await api.readTab(tabId)).view.video?.mediaKey, 'before');
    await api.controlTab(tabId, 'find', 'title');
    await api.controlTab(tabId, 'clearMatches');
    assert.deepEqual(closed, []);
    const changing = api.controlTab(tabId, action);
    await sent.promise;
    assert.deepEqual(closed, [tabId]);
    const interim = await api.readTab(tabId);
    assert.equal(interim.view.loading, true);
    assert.equal(interim.view.video, undefined);
    assert.equal(commands.filter(row => row.operation === 'read').length, 1);
    await assert.rejects(host.downloadTarget(tabId, media), /changed/);
    finish.resolve();
    await changing;
    await assert.rejects(host.downloadTarget(tabId, media), /changed/);
    assert.equal((await api.readTab(tabId)).view.loading, false);
    await api.closeTab(tabId);
  }
});

test('a later address waits for its own tab only and closing retires queued navigation', { timeout: 5000 }, async t => {
  for (const close of [false, true]) {
    const { transport, commands, pages } = environment();
    const { controller: api } = await createWebEngine(transport);
    const first = await api.openTab({ url: 'https://a.example/first' });
    const other = await api.openTab({ url: 'https://b.example/first' });
    const request = transport.request, sent = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    t.after(() => finish.resolve());
    transport.request = async <T>(command: Record<string, unknown>) => {
      const reply = await request<T>(command);
      if (command.url === 'https://a.example/second') { sent.resolve(); await finish.promise; }
      return reply;
    };
    const second = api.navigateTab(first.tabId, 'https://a.example/second');
    await sent.promise;
    const third = api.navigateTab(first.tabId, 'https://a.example/third');
    await api.navigateTab(other.tabId, 'https://b.example/new');
    assert.equal(pages.get(other.tabId)?.url, 'https://b.example/new');
    assert.equal(pages.get(first.tabId)?.url, 'https://a.example/second');
    if (close) {
      await Promise.all([api.closeTab(first.tabId), api.closeTab(first.tabId)]);
      finish.resolve();
      await Promise.all([assert.rejects(second, /closed/), assert.rejects(third, /closed/)]);
      assert.equal(commands.filter(row => row.operation === 'close').length, 1);
      assert.ok(!commands.some(row => row.url === 'https://a.example/third'));
    } else {
      finish.resolve();
      assert.equal((await second).url, 'https://a.example/second');
      assert.equal((await third).url, 'https://a.example/third');
      assert.equal((await api.readTab(first.tabId)).view.url, 'https://a.example/third');
      await api.closeTab(first.tabId);
    }
    await api.closeTab(other.tabId);
  }
});

test('a late crash report from the previous page cannot close a new video on the same tab', async () => {
  const { transport, pages } = environment();
  const closed: string[] = [];
  transport.frames = { initialization: '', async inspect() { return { status: 'available' }; },
    async select() { return { active: true, protectedContentBypassed: false }; }, close(id) { closed.push(id); } };
  const { controller: api } = await createWebEngine(transport);
  const { tabId } = await api.openTab({ url: 'https://example.org/old' });
  const request = transport.request, finish = Promise.withResolvers<void>();
  pages.get(tabId)!.crashed = true;
  transport.request = async <T>(command: Record<string, unknown>) => {
    const snapshot = await request<T>(command);
    if (command.operation === 'read') await finish.promise;
    return snapshot;
  };
  const previous = api.readTab(tabId);
  await api.navigateTab(tabId, 'https://example.org/new');
  pages.get(tabId)!.crashed = false;
  assert.deepEqual(closed, [tabId]);
  finish.resolve();
  const { view } = await previous;
  assert.equal(view.url, 'https://example.org/new');
  assert.equal(view.crashed, undefined);
  assert.deepEqual(closed, [tabId]);
  await api.closeTab(tabId);
});

test('revoking a workspace retires its live tabs, pending profile and first effect write', { timeout: 5000 }, async () => {
  const { transport, storage, commands } = environment();
  const owner = new AbortController();
  const registering = Promise.withResolvers<void>(), marking = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const closed: string[] = [];
  transport.signal = owner.signal;
  transport.frames = { initialization: '', async inspect() { return { status: 'available' }; },
    async select() { return { active: true, protectedContentBypassed: false }; }, close(id) { closed.push(id); } };
  transport.storage = slot => {
    const scoped = storage(slot);
    return { ...scoped, async set(key, value) {
      if (slot === 'web-index' || key.startsWith('@host/playback-plugins/')) {
        (slot === 'web-index' ? registering : marking).resolve();
        await finish.promise;
      }
      await scoped.set(key, value);
    } };
  };
  transport.playbackPlugins = { storage: id => storage(id), async clear() {} };
  const host = await createWebEngine(transport), api = host.controller;
  const { tabId } = await api.openTab({ url: 'https://movie.example/' });
  await api.readTab(tabId);
  const id = 'a'.repeat(32), plugin = 'independent-shader';
  const added = api.ensureProfile(id, { label: 'Movies' });
  const saved = host.playbackProfile('default').storage(plugin).set('level', 'stale');
  await Promise.all([registering.promise, marking.promise]);
  owner.abort();
  assert.equal(host.ownsTab(tabId, 'default'), false);
  assert.equal(host.ownsProfile('default'), false);
  assert.deepEqual(closed, [tabId]);
  finish.resolve();
  await Promise.all([assert.rejects(added, { name: 'AbortError' }), assert.rejects(saved, /closed/)]);
  assert.equal(host.ownsProfile(id), false);
  assert.equal(await storage(plugin).get('level'), null);
  await assert.rejects(api.readTab(tabId), /closed/);
  await assert.rejects(api.deleteProfile(id), { name: 'AbortError' });
  await assert.rejects(api.listProfiles(), { name: 'AbortError' });
  await assert.rejects(host.present(), { name: 'AbortError' });
  await assert.rejects(createWebEngine(transport), { name: 'AbortError' });
  assert.deepEqual(commands.map(item => item.operation), ['open', 'read']);
});

test('profile deletion drains dispatched writes and closes a late native tab before the name can be reused', { timeout: 5000 }, async () => {
  const { transport, storage, commands, pages } = environment();
  const id = 'a'.repeat(32), other = 'b'.repeat(32);
  const writing = Promise.withResolvers<void>(), opening = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let oldScriptStorage: ReturnType<typeof storage> | undefined;
  let scriptSignal: AbortSignal | undefined;
  let sessions = 0;
  transport.storage = slot => {
    const store = storage(slot);
    if (slot !== 'web-' + id) return store;
    return { ...store, async set(key, value) {
      writing.resolve();
      await finish.promise;
      await store.set(key, value);
    } };
  };
  transport.documentScripts = async (profile, store, signal) => {
    if (profile.profileId === id) {
      sessions++;
      oldScriptStorage = store;
      scriptSignal = signal;
    }
    return createScriptProfile(profile, store, { signal, async confirm() { return true; },
      async exchange() { throw Error('Unexpected request'); }, async *http() { throw Error('Unexpected download'); } });
  };
  const request = transport.request;
  transport.request = async <T>(command: Record<string, unknown>) => {
    if (command.operation === 'open') { opening.resolve(); await finish.promise; }
    return request<T>(command);
  };
  const host = await createWebEngine(transport), api = host.controller;
  await Promise.all([api.ensureProfile(id, { label: 'One' }), api.ensureProfile(other, { label: 'Two' })]);
  assert.deepEqual((await (await createWebEngine(transport)).controller.listProfiles()).map(item => item.profileId),
    ['default', id, other]);
  const write = api.setProfileValue(id, 'history', 'private activity');
  const view = api.openTab({ profileId: id, url: 'https://movie.example/' });
  await Promise.all([opening.promise, writing.promise, api.listUserscripts!(id)]);
  assert.equal(sessions, 1);
  const original = oldScriptStorage!;
  const deletion = api.deleteProfile(id);
  assert.equal(host.ownsProfile(id), false);
  assert.equal(scriptSignal?.aborted, true);
  await assert.rejects(api.setProfileValue(id, 'bookmarks', 'late'));
  await assert.rejects(api.getProfileValue(id, 'history'));
  await assert.rejects(api.openTab({ profileId: id, url: 'https://movie.example/' }));
  await assert.rejects(api.ensureProfile(id, { label: 'Too early' }));
  await assert.rejects(api.deleteProfile(id));
  await assert.rejects(api.listDownloads(id));
  assert.equal(commands.some(item => item.operation === 'deleteProfile'), false);
  await api.setProfileValue(other, 'session', 'kept');
  finish.resolve();
  await Promise.all([assert.rejects(write), assert.rejects(view), deletion]);
  assert.deepEqual(commands.map(item => item.operation), ['open', 'close', 'deleteProfile']);
  assert.equal(pages.size, 0);
  assert.deepEqual(await storage('web-' + id).listKeys(), []);
  await api.ensureProfile(id, { label: 'New profile' });
  await assert.rejects(original.set('catalog', 'retired'));
  assert.equal(await api.getProfileValue(id, 'history'), null);
  assert.equal(await api.getProfileValue(other, 'session'), 'kept');
  assert.deepEqual(await storage('scripts-' + id).listKeys(), []);
});

test('a partially erased profile cannot reopen and cold recovery resumes at the unfinished scope', async () => {
  const { transport, storage, commands } = environment();
  const api = (await createWebEngine(transport)).controller;
  const id = 'e'.repeat(32), other = 'f'.repeat(32);
  await api.ensureProfile(id, { label: 'Removing' });
  await api.setProfileValue(id, 'history', 'closed');
  await storage('scripts-' + id).set('catalog', 'scripts');
  const clear = transport.clear;
  transport.clear = async slot => {
    if (slot === 'scripts-' + id) throw Error('Interrupted');
    await clear(slot);
  };
  await assert.rejects(api.deleteProfile(id), /Interrupted/);
  assert.equal((await api.listProfiles()).find(item => item.profileId === id)?.removalPending, true);
  assert.deepEqual(await storage('web-' + id).listKeys(), []);
  assert.equal(await storage('scripts-' + id).get('catalog'), 'scripts');
  await assert.rejects(api.ensureProfile(id, { label: 'Reuse' }));
  const again = (await createWebEngine(transport)).controller;
  await assert.rejects(again.openTab({ profileId: id, url: 'https://example.test/' }));
  await assert.rejects(again.setProfileValue(id, 'session', 'late'));
  await again.ensureProfile(other, { label: 'Available' });
  await again.setProfileValue('default', 'session', 'default');
  transport.clear = clear;
  const recovered = (await createWebEngine(transport)).controller;
  assert.deepEqual((await recovered.listProfiles()).map(item => item.profileId), ['default', other]);
  assert.deepEqual(await storage('scripts-' + id).listKeys(), []);
  assert.equal(await recovered.getProfileValue('default', 'session'), 'default');
  assert.equal(commands.filter(item => item.operation === 'deleteProfile').length, 1);
  assert.ok(!(await storage('web-index').get('profiles'))!.includes(id));
});

test('a failed partition removal remains visible for retry without restoring its tabs', async () => {
  const { transport } = environment();
  const { session, registry } = await packaged(transport);
  try {
    const { activeProfileId: id } = await session.executeAction('createProfile', { label: 'Temporary' });
    await session.executeAction('go', { address: 'movie.example' });
    const original = transport.request;
    transport.request = async <T>(cmd: Record<string, unknown>) => {
      if (cmd.operation === 'deleteProfile') throw Error('Native partition busy');
      return original<T>(cmd);
    };
    await assert.rejects(session.executeAction('deleteProfile', { id }));
    const state = await session.executeAction('panel', { name: 'profiles' });
    const row = state.controls?.panel?.rows.find(row => row.key === id);
    assert.equal(state.activeProfileId, 'default');
    assert.equal(row?.detail, 'Removal incomplete. Retry deletion.');
    assert.equal(row?.actions.find(item => item.id === 'profile')?.disabled, true);
    assert.ok(row?.actions.find(item => item.id === 'deleteProfile')?.confirmation);
    await assert.rejects(session.executeAction('profile', { id }));
    transport.request = original;
    const cleaned = await session.executeAction('deleteProfile', { id });
    assert.deepEqual(cleaned.profiles.map(item => item.profileId), ['default']);
  } finally { await registry.disposeAll(); }
});

test('private profiles remain in memory and deletion removes the native partition and its scoped data', async () => {
  const { transport, backend, commands, storage } = environment();
  const { session } = await packaged(transport);
  const privateState = await session.executeAction('createProfile', { ephemeral: true });
  assert.equal(privateState.profiles[1]?.ephemeral, true);
  await session.executeAction('go', { address: 'secret.example' });
  await session.getSnapshot();
  assert.deepEqual(await backend.keys(''), []);
  await session.executeAction('profile', { id: 'default' });
  const next = await session.executeAction('createProfile', { label: 'Other' });
  const id = next.activeProfileId;
  await session.executeAction('go', { address: 'movie trailer' });
  assert.match((await session.getSnapshot()).tabs[0]!.url, /movie%20trailer/);
  assert.ok((await storage('web-' + id).listKeys()).includes('history'));
  await session.executeAction('deleteProfile', { id });
  assert.ok(commands.some(c => c.operation === 'deleteProfile' && c.profileId === id));
  assert.deepEqual(await storage('web-' + id).listKeys(), []);
  assert.deepEqual((await (await createWebEngine(transport)).controller.listProfiles()).map(p => p.profileId), ['default']);
  await session.dispose();
});

test('viewport authority rejects unknown profiles, stale tabs, host schemes and commands outside the SDK', async () => {
  const { transport, commands } = environment();
  const { controller, present } = await createWebEngine(transport);
  for (const url of ['file:///tmp/foo', 'tauri://localhost/', 'http://ipc.localhost./', 'https://u:p@site.test/']) {
    await assert.rejects(controller.openTab({ url }));
  }
  await assert.rejects(controller.openTab({ profileId: 'stale', url: 'https://example.org' }));
  await assert.rejects(controller.ensureProfile('default', { ephemeral: true }));
  await assert.rejects(controller.ensureProfile('../profile', { label: 'Invalid' }));
  await assert.rejects(controller.deleteProfile('default'));
  await assert.rejects(controller.getProfileValue('hidden', 'history'));
  assert.equal(commands.length, 0);
  const view = await controller.openTab({ url: 'https://example.org' });
  await assert.rejects(controller.controlTab(view.tabId, 'shutdown' as 'back'));
  await present(view.tabId, { x: 0, y: 120, width: 400, height: 200 });
  await controller.closeTab(view.tabId);
  await assert.rejects(present(view.tabId));
  await assert.rejects(controller.readTab(view.tabId));
  assert.deepEqual(commands.map(c => c.operation), ['open', 'present', 'close']);
});

test('a backend without memory-only partitions never advertises private browsing or stores it on disk', async () => {
  const { transport, backend } = environment();
  const { session } = await packaged({ ...transport, privateProfiles: false });
  const manager = await session.executeAction('panel', { name: 'profiles' });
  assert.ok(!manager.controls?.panel?.actions.some(action => action.payload?.ephemeral));
  await assert.rejects(session.executeAction('createProfile', { ephemeral: true }), /In-memory/);
  assert.deepEqual(await backend.keys(''), []);
  await session.dispose();
});

test('only persistent unrestricted workspaces can manage extensions and run actions on their own live tab', async () => {
  const { transport, pages, commands } = environment();
  const id = '1'.repeat(32);
  const { controller: legacy } = await createWebEngine(transport);
  assert.equal(legacy.webExtensions, undefined);
  transport.webExtensions = true;
  const request = transport.request;
  let present = false, enabled = false;
  transport.request = async <T>(command: Record<string, unknown>) => {
    const response = await request<T>(command);
    if (command.operation !== 'extensions') return response;
    assert.deepEqual(command.profile, { id: 'default', ephemeral: false });
    if (command.kind === 'install') { present = true; enabled = true; }
    if (command.kind === 'disable') enabled = false;
    if (command.kind === 'enable') enabled = true;
    if (command.kind === 'remove') present = false;
    return { items: present ? [{ id, enabled, name: 'Page inspector', version: '1', hasAction: true }] : [] } as T;
  };
  const { session } = await packaged(transport);
  const initial = await session.executeAction('go', { address: 'example.org' });
  const profileId = initial.activeProfileId;
  const panel = await session.executeAction('panel', { name: 'extensions' });
  const actions = panel.controls!.panel!.actions!;
  assert.deepEqual(actions.map(action => action.label), ['Return to page', 'Install unpacked extension']);
  const install = actions[1]!;
  assert.deepEqual(install.payload, { profileId, kind: 'install' });
  const installed = await session.executeAction(install.id, install.payload);
  assert.equal(installed.controls?.panel?.rows[0]?.title, 'Page inspector · 1');
  assert.equal(pages.has(initial.activeTabId!), false);
  assert.equal(pages.size, 1);
  const run = installed.controls!.panel!.rows[0]!.actions[0]!;
  assert.equal(run.label, 'Run on this tab');
  await assert.rejects(session.executeAction('extension', { ...run.payload, tabId: initial.activeTabId }), /tab changed/);
  await session.executeAction(run.id, run.payload);
  assert.equal(commands.find(c => c.kind === 'perform')!.tabId, installed.activeTabId);
  await session.executeAction('panel', { name: 'extensions' });
  const disabled = await session.executeAction('extension', { kind: 'disable', id, profileId });
  assert.equal(pages.has(installed.activeTabId!), false);
  assert.deepEqual(disabled.controls!.panel!.rows[0]!.actions.map(item => item.label), ['Enable', 'Remove']);
  await session.executeAction('extension', { kind: 'enable', id, profileId });
  assert.equal((await session.executeAction('extension', { kind: 'remove', id, profileId })).controls?.panel?.rows.length, 0);
  await session.executeAction('createProfile', { ephemeral: true });
  await assert.rejects(session.executeAction('panel', { name: 'extensions' }), /unavailable/);
  await session.dispose();
  const { controller } = await createWebEngine(transport);
  const other = '2'.repeat(32);
  await controller.ensureProfile(other, { label: 'Second' });
  const tab = await controller.openTab({ profileId: other, url: 'https://other.example/' });
  await assert.rejects(controller.webExtensions!('default', { kind: 'perform', id, tabId: tab.tabId }), /Unavailable/);
  await assert.rejects(controller.webExtensions!(other, { kind: 'remove', id: '../private' }), /identifier/);
  await controller.closeTab(tab.tabId);
});

test('the packaged workspace installs, pauses and revokes scripts within one profile and restores them on reopen', async () => {
  const { transport, pages, commands, backend } = environment();
  const lifetime = new AbortController();
  transport.documentScripts = (profile, store) => createScriptProfile(profile, store, {
    signal: lifetime.signal, async confirm() { return true; }, async exchange() { throw Error('Unexpected request'); },
    async *http() { throw Error('No external resources'); },
  });
  const code = '// ==UserScript==\n// @name Page marker\n// @match https://example.org/*\n// ==/UserScript==\nwindow.marker = 1;';
  const { session } = await packaged(transport);
  const first = await session.executeAction('go', { address: 'example.org' });
  const profileId = first.activeProfileId;
  const link = 'https://update.greasyfork.org/scripts/12345/Example.user.js';
  const offered = await session.executeAction('go', { address: link });
  assert.equal(offered.controls?.panel?.scriptImport?.url, link);
  assert.equal(offered.tabs[0]?.url, 'https://example.org/');
  assert.equal(offered.activeTabId, first.activeTabId);
  await session.executeAction('panel');
  await session.executeAction('panel', { name: 'scripts' });
  const editor = await session.executeAction('editScript', { profileId });
  assert.ok(editor.controls?.panel?.forms?.[0]?.fields[0]?.multiline);
  const installed = await session.executeAction('installScript', { profileId, code });
  assert.equal(pages.size, 1);
  assert.ok(!pages.has(first.activeTabId!));
  assert.match(String(commands.filter(item => item.operation === 'open').at(-1)?.initialization), /window.marker = 1/);
  const entry = installed.controls?.panel?.rows[0]!;
  assert.equal(entry.title, 'Page marker');
  const enabled = await session.executeAction('panel');
  const one = enabled.controls!.chrome!.scriptMenu!.items[0]!;
  assert.equal(one.pressed, true);
  const pausedScript = await session.executeAction(one.id, one.payload);
  const off = pausedScript.controls!.chrome!.scriptMenu!.items[0]!;
  assert.equal(off.pressed, false);
  assert.equal(off.label, 'Page marker');
  await assert.rejects(session.executeAction(one.id, one.payload));
  const view = await session.executeAction(off.id, off.payload);
  const toggle = view.controls!.leading!.find(item => item.id === 'toggleScripts')!;
  await assert.rejects(session.executeAction(toggle.id, { ...toggle.payload, site: 'other.org' }), /Site changed/);
  const paused = await session.executeAction(toggle.id, toggle.payload);
  assert.ok(paused.tabs[0]!.scriptsPaused);
  const other = await session.executeAction('createProfile', { ephemeral: true });
  assert.equal((await session.executeAction('panel', { name: 'scripts' })).controls?.panel?.rows.length, 0);
  await session.executeAction('editScript', { profileId: other.activeProfileId });
  await session.executeAction('installScript', { profileId: other.activeProfileId, code });
  assert.ok((await backend.keys('')).every(key => !key.includes(other.activeProfileId)));
  await session.dispose();
  const reopened = (await packaged(transport)).session;
  const snapshot = await reopened.getSnapshot();
  assert.equal(snapshot.activeProfileId, profileId);
  assert.ok(snapshot.tabs[0]!.scriptsPaused);
  await reopened.executeAction('panel', { name: 'scripts' });
  const disabled = await reopened.executeAction('enableScript', { profileId, id: entry.key, enabled: false });
  assert.equal(disabled.controls!.panel!.rows[0]!.actions[0]!.label, 'Enable');
  assert.equal(commands.filter(item => item.operation === 'open').at(-1)?.initialization, languageScript(['en-US']));
  const empty = await reopened.executeAction('removeScript', { profileId, id: entry.key });
  assert.equal(empty.controls!.panel!.rows.length, 0);
  await reopened.dispose();
  lifetime.abort();
});

test('data cleanup keeps native scopes exact, retains files and never promotes unsupported requests to full deletion', async () => {
  const { transport, commands } = environment();
  const send = transport.request;
  transport.dataRemoval = { kinds: ['all', 'storage', 'cache', 'cookies'], recent: ['storage', 'cache'],
    bySite: ['all', 'storage', 'cache', 'cookies'], siteScope: 'record' };
  transport.request = async <T>(command: Record<string, unknown>) => {
    if (command.operation === 'webDataSites') return { items: ['example.org', 'example.org', 'other.example'] } as T;
    return send<T>(command);
  };
  const { session } = await packaged(transport);
  const profile = await session.executeAction('createProfile', { label: 'Work' });
  const profileId = profile.activeProfileId;
  await session.executeAction('go', { address: 'example.org' });
  await session.getSnapshot();
  const panel = (await session.executeAction('panel', { name: 'privacy' })).controls!.panel!;
  const site = panel.rows.find(row => row.title === 'example.org')!;
  assert.equal(panel.rows.filter(row => row.title === 'example.org').length, 1);
  assert.equal(panel.rows.find(row => row.title === 'Cookies')?.actions.length, 1);
  const remove = site.actions.find(item => item.label === 'Cookies')!;
  assert.match(remove.confirmation!, /example.org/);
  assert.match(remove.confirmation!, /Work/);
  await session.executeAction(remove.id, remove.payload);
  await session.executeAction('clearWebData', { profileId, kind: 'storage', hours: 24 });
  assert.equal((await session.getSnapshot()).history.length, 1);
  await assert.rejects(session.executeAction('clearWebData', { profileId, kind: 'cookies', hours: 1 }), /time range/);
  await assert.rejects(session.executeAction('clearWebData', { profileId, kind: 'storage', site: '', hours: 1 }), /site/);
  await assert.rejects(session.executeAction('clearWebData', { profileId, kind: 'storage', site: 'x', hours: 24 }), /site/);
  await assert.rejects(session.executeAction('clearWebData', { profileId: 'default', kind: 'all' }), /Profile changed/);
  const cleared = commands.filter(command => command.operation === 'clearWebData');
  assert.equal(cleared.length, 2);
  assert.deepEqual(cleared[0]?.profile, { id: profileId, ephemeral: false });
  assert.equal(cleared[0]?.site, 'example.org');
  assert.equal(cleared[0]?.kind, 'cookies');
  assert.equal(cleared[1]?.hours, 24);
  const submit = panel.removal!.submit;
  await assert.rejects(session.executeAction(submit.id, { ...submit.payload, kinds: ['storage', 'cookies'], hours: 672 }));
  assert.equal(commands.filter(command => command.operation === 'clearWebData').length, 2);
  await session.executeAction(submit.id, { ...submit.payload, kinds: ['history', 'storage', 'cache'], hours: 672 });
  assert.deepEqual(commands.filter(command => command.operation === 'clearWebData').slice(2)
    .map(command => [command.kind, command.hours]), [['storage', 672], ['cache', 672]]);
  assert.ok(commands.every(c => c.operation !== 'deleteDownload' && c.operation !== 'deleteProfile'));
  await session.dispose();
});

test('origin cleanup is limited to exact web origins and supported categories', async () => {
  const { transport, commands } = environment();
  transport.dataRemoval = { kinds: ['all', 'storage', 'cookies'], recent: [], bySite: ['storage'], siteScope: 'origin' };
  const { controller } = await createWebEngine(transport);
  for (const site of ['about:blank', 'https://ipc.localhost', 'https://example.org/a', 'https://user@example.org']) {
    await assert.rejects(controller.clearWebData('default', { kind: 'storage', site }));
  }
  const site = 'https://example.org:8443';
  await assert.rejects(controller.clearWebData('default', { kind: 'all', site }));
  await assert.rejects(controller.clearWebData('missing', { kind: 'storage', site }));
  await controller.clearWebData('default', { kind: 'storage', site });
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.site, site);
});

test('active transfers lead the downloads panel without reordering history or exposing source paths', async () => {
  const { transport } = environment();
  const send = transport.request;
  const pending = { id: 'a'.repeat(32), profileId: 'default', fileName: 'concert.flac', status: 'downloading',
    receivedBytes: 512, playableInClient: false, url: 'blob:https://media.example:8443/private-id' };
  const failed = { ...pending, id: 'b'.repeat(32), status: 'failed', url: 'https://media.example:9443/secret' };
  transport.request = async <T>(command: Record<string, unknown>) => command.operation === 'downloads'
    ? [{ ...pending }, failed] as T : send<T>(command);
  const { session } = await packaged(transport);
  const panel = await session.executeAction('panel', { name: 'downloads' });
  assert.deepEqual(panel.downloads.map(row => row.id), [failed.id, pending.id]);
  assert.deepEqual(panel.controls?.panel?.rows.map(row => row.detail), ['media.example:8443', 'media.example:9443']);
  assert.equal(panel.controls?.panel?.rows[0]?.actions.length, 0);
  for (const [query, expected] of [[':9443', [failed.id]], ['https://MEDIA.example:8443/', [pending.id]],
    ['secret', []], ['private-id', []]] as const) {
    const filtered = await session.executeAction('filter', { query });
    assert.deepEqual(filtered.controls?.panel?.rows.map(row => row.key), expected);
  }
  pending.status = 'cancelled';
  await session.getSnapshot();
  const ended = await session.executeAction('filter', { query: '' });
  assert.deepEqual(ended.controls?.panel?.rows.map(row => row.key), [failed.id, pending.id]);
  await session.dispose();
});

test('download metadata follows the owning profile and removing a record never deletes the file', async () => {
  const { transport, commands } = environment();
  const send = transport.request;
  const file = { id: 'a'.repeat(32), profileId: 'default', fileName: 'movie.mp4', url: 'blob:https://example.org/id',
    status: 'downloading', receivedBytes: 512, playableInClient: false };
  transport.request = async <T>(command: Record<string, unknown>) => {
    if (command.operation === 'downloads') return (command.profileId === 'default' ? [{ ...file }] : []) as T;
    return send<T>(command);
  };
  const { session } = await packaged(transport);
  await session.executeAction('go', { address: 'example.org' });
  assert.equal((await session.getSnapshot()).downloads[0]?.receivedBytes, 512);
  await assert.rejects(session.executeAction('forgetDownload', { id: file.id }));
  Object.assign(file, { receivedBytes: 1024, status: 'completed', playableInClient: true });
  await session.getSnapshot();
  const panel = await session.executeAction('panel', { name: 'downloads' });
  assert.equal(panel.controls?.panel?.rows[0]?.actions[0]?.download?.operation, 'play');
  assert.equal(panel.controls?.panel?.rows[0]?.detail, 'example.org');
  assert.equal(panel.controls?.panel?.forms?.[0]?.submit.id, 'filter');
  for (const query of ['MOVIE', 'Example.ORG', '.mp4']) {
    const filtered = await session.executeAction('filter', { query });
    assert.deepEqual(filtered.controls?.panel?.rows.map(row => row.key), [file.id]);
    assert.ok(!filtered.controls?.panel?.actions.some(action => action.id === 'clearDownloads'));
  }
  const unmatched = await session.executeAction('filter', { query: '/id' });
  assert.equal(unmatched.controls?.panel?.rows.length, 0);
  assert.equal(unmatched.downloads.length, 1);
  assert.equal((await session.executeAction('panel', { name: 'history' })).searchQuery, '');
  assert.equal((await session.executeAction('createProfile', { ephemeral: true })).downloads.length, 0);
  await session.executeAction('profile', { id: 'default' });
  assert.equal((await session.executeAction('clearDownloads')).downloads.length, 0);
  assert.ok(commands.some(c => c.operation === 'forgetDownload'));
  assert.ok(!commands.some(c => c.operation === 'deleteDownload'));
  await session.dispose();
});

test('native airspace clips both edges, occludes short viewports and coalesces outstanding moves', async () => {
  const { HostAirspaceCoordinator, webPresentation } = await import('../../packages/host-core/src/web-airspace.ts');
  const box = { top: 44.25, left: -0.5, right: 611.75, bottom: 694.5 };
  const panel = { top: 0, left: 0, right: 600, bottom: 650.25 };
  for (const scale of [1, 1.25, 1.5, 2]) {
    const frame = webPresentation('a', box, panel, scale, false);
    assert.deepEqual(frame.bounds, {
      x: 0, y: Math.round(44.25 * scale), width: 600 * scale,
      height: Math.round(650.25 * scale) - Math.round(44.25 * scale), scale,
    });
    for (const value of [
      webPresentation('a', box, panel, scale, true),
      webPresentation('a', box, { ...panel, bottom: 92 }, scale, false),
      webPresentation('a', { ...box, left: 599.99 }, panel, scale, false),
      webPresentation('a', { ...box, left: 613 }, panel, scale, false),
    ]) assert.deepEqual(value, { tabId: 'a', occluded: true, pauseMedia: false });
    assert.equal(webPresentation('a', box, { ...panel, bottom: 92.25 }, scale, false).occluded, false);
  }
  const first = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const events: string[] = [];
  const host = new HostAirspaceCoordinator(async next => {
    events.push(next.tabId ?? 'suspend');
    if (events.length === 1) await first.promise;
    if (events.length === 2) finish.resolve();
  }, error => assert.fail(String(error)));
  host.update(webPresentation('a', box, panel, 1, false));
  host.update(webPresentation('a', { ...box, top: 62 }, panel, 1, false));
  host.update(webPresentation('b', box, panel, 1, false));
  host.update(webPresentation('c', box, panel, 1, false));
  first.resolve();
  await finish.promise;
  assert.deepEqual(events, ['a', 'c']);
  host.update(webPresentation('c', box, panel, 1, false));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['a', 'c']);
  host.update(webPresentation(undefined, box, panel, 1, false));
  host.close();
  assert.deepEqual(events, ['a', 'c', 'suspend']);
});

test('panel coverage keeps the current tab while a full handoff revokes its audio', async () => {
  const { transport, commands } = environment();
  const { controller, present } = await createWebEngine(transport);
  const { tabId } = await controller.openTab({ url: 'https://video.example/' });
  const bounds = { x: 0, y: 44, width: 800, height: 650 };
  await present(tabId, bounds);
  await present(tabId, undefined, true);
  await present(tabId, undefined, true);
  await present(tabId, bounds);
  await present();
  assert.deepEqual(commands.slice(1).map(next => [next.tabId, next.occluded, next.pauseMedia]), [
    [tabId, false, false], [tabId, true, false], [tabId, false, false], [undefined, true, true],
  ]);
  assert.equal((await controller.readTab(tabId)).view.url, 'https://video.example/');
});

test('browser replaces initial redirects, protects address input and dismisses find on navigation', async () => {
  const { transport, pages, commands } = environment();
  const { session } = await packaged({ ...transport, privateProfiles: undefined });
  const start = await session.getSnapshot();
  assert.equal(start.controls?.chrome?.mode, 'browser');
  assert.equal(start.controls?.chrome?.omnibox?.security, 'blank');
  assert.equal(start.controls?.chrome?.omnibox?.searchEngine, 'DuckDuckGo');
  assert.ok(!start.controls?.chrome?.overflowSections.flatMap(s => s.actions).some(action => action.payload?.ephemeral));
  for (const address of ['user:password@bad.example', 'user@bad.example', 'javascript:noop()', 'intent://tracker',
    'https://u:p@bad.example', 'https://', 'https:///bad.example', 'example.org:bad', 'https://bad host']) {
    await assert.rejects(session.executeAction('go', { address }));
  }
  assert.equal(pages.size, 0);
  const initial = await session.executeAction('go', { address: 'www.video.example' });
  const page = pages.get(initial.activeTabId!)!;
  page.url = 'https://m.video.example/';
  const redirected = await session.getSnapshot();
  assert.equal(redirected.tabs[0]?.canGoBack, false);
  assert.equal(redirected.controls?.chrome?.back, undefined);
  assert.equal(redirected.controls?.chrome?.omnibox?.displayHost, 'm.video.example');
  assert.equal(redirected.controls?.chrome?.omnibox?.security, 'https');
  page.url = 'https://m.video.example/episode';
  assert.equal((await session.getSnapshot()).tabs[0]?.canGoBack, true);
  await session.executeAction('find');
  await session.executeAction('match', { text: 'track' });
  assert.equal(commands.at(-1)?.operation, 'find');
  const searching = await session.getSnapshot();
  const back = searching.controls!.chrome!.back!;
  assert.equal(searching.controls?.chrome?.findBar?.query, 'track');
  await session.executeAction(back.id, back.payload);
  assert.equal(commands.at(-1)?.operation, 'clearMatches');
  const returned = await session.executeAction('back');
  assert.equal(returned.tabs[0]?.url, 'https://m.video.example/');
  assert.equal(returned.tabs[0]?.canGoBack, false);
  await session.dispose();
});

test('frame selection remains bound to one document through changes in media and consent', { timeout: 5000 }, async () => {
  const { transport } = environment();
  const finish = Promise.withResolvers<void>(), entered = Promise.withResolvers<AbortSignal>();
  const applied: string[] = [];
  let key = 'original';
  transport.frames = {
    initialization: '',
    async inspect() { return { status: 'available', mediaKey: key }; },
    async select(id, target, request) {
      if (target === 'none') return { active: false, protectedContentBypassed: false };
      assert.equal(request?.mediaKey, key);
      entered.resolve(request!.signal);
      await finish.promise;
      request!.signal.throwIfAborted();
      applied.push(id);
      return { active: true, protectedContentBypassed: false };
    },
    close() {},
  };
  const host = await createWebEngine(transport), api = host.controller;
  const url = 'https://test.example/movie';
  const { tabId } = await api.openTab({ url });
  await api.readTab(tabId);
  const preferences = host.shaderPreferences('default');
  const choice = { provider: 'color', preset: 'scale', values: {}, allowSdr: true };
  await preferences.write(choice);
  const enable = () => api.setFrameCaptureTarget!(tabId, 'webgpu-canvas');
  const pending = enable();
  const signal = await entered.promise;
  assert.equal(signal.aborted, false);
  await preferences.write({ ...choice, preset: '' });
  await preferences.write(choice);
  assert.equal(signal.aborted, true);
  finish.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  const cancelled = enable();
  await api.setFrameCaptureTarget!(tabId, 'none');
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(applied, []);
  await api.navigateTab(tabId, url);
  key = 'replacement';
  await api.readTab(tabId);
  assert.ok((await enable()).active);
  assert.deepEqual(applied, [tabId]);
  await api.closeTab(tabId);
});

test('reader progress cannot supersede a shader decision or undo a failed revocation', async () => {
  const { transport, storage } = environment();
  let blocked = false;
  transport.storage = slot => {
    const data = storage(slot);
    return { ...data, async delete(key) {
      if (key === '@host/video-shaders' && blocked) throw Error('Storage busy');
      await data.delete(key);
    } };
  };
  const active = new Set<string>();
  transport.frames = { initialization: '', async inspect() { return { status: 'available' }; },
    async select(id) { active.add(id); return { active: true, protectedContentBypassed: false }; },
    close(id) { active.delete(id); } };
  const host = await createWebEngine(transport), api = host.controller;
  const { tabId } = await api.openTab({ url: 'https://movie.example/' });
  await api.readTab(tabId);
  const video = () => api.setFrameCaptureTarget!(tabId, 'webgpu-canvas');
  const preferences = host.shaderPreferences('default'), book = host.readerStorage('default', 'e'.repeat(32));
  const choice = { provider: 'color', preset: 'scale', values: {}, allowSdr: true };
  const off = { provider: '', preset: '', values: {}, allowSdr: false };
  await preferences.write(choice);
  assert.ok((await video()).active);
  blocked = true;
  await Promise.all([assert.rejects(preferences.write(off), /Storage busy/), book.set('position', '2')]);
  assert.equal(active.size, 0);
  assert.deepEqual(await preferences.read(), off);
  await assert.rejects(video(), /consent/);
  blocked = false;
  await Promise.all([preferences.write(choice), book.set('position', '3')]);
  assert.equal(await book.get('position'), '3');
  assert.deepEqual(await preferences.read(), choice);
  assert.ok((await video()).active);
  await Promise.all([preferences.write(choice), preferences.write(off), book.delete('position')]);
  assert.equal(await book.get('position'), null);
  await assert.rejects(video(), /consent/);
  await api.closeTab(tabId);
});

test('frame consent is a host-only profile setting and cannot survive profile deletion or private teardown', async () => {
  const { transport, storage } = environment();
  const active = new Set<string>();
  transport.frames = {
    initialization: '',
    async inspect() { return { status: 'available' }; },
    async select(id, target) {
      if (target === 'none') active.delete(id);
      else active.add(id);
      return { active: active.has(id), protectedContentBypassed: false };
    },
    close(id) { active.delete(id); },
  };
  const host = await createWebEngine(transport);
  const api = host.controller, id = 'a'.repeat(32), secret = 'b'.repeat(32);
  await api.ensureProfile(id, { label: 'Stored' });
  await api.ensureProfile(secret, { label: 'Private', ephemeral: true });
  const { tabId } = await api.openTab({ profileId: id, url: 'https://test.example' });
  await api.readTab(tabId);
  const video = () => api.setFrameCaptureTarget!(tabId, 'webgpu-canvas');
  const normal = host.shaderPreferences(id), temporary = host.shaderPreferences(secret);
  const bookId = 'c'.repeat(32);
  const persistentBook = host.readerStorage(id, bookId), privateBook = host.readerStorage(secret, bookId);
  await persistentBook.set('position', '{"page":1}');
  await privateBook.set('position', '{"page":4}');
  assert.equal(await privateBook.get('position'), '{"page":4}');
  assert.equal(await persistentBook.get('position'), '{"page":1}');
  await assert.rejects(api.getProfileValue(id, '@host/reader/' + bookId + '/position'), /profile key/);
  const choice = { provider: 'color', preset: 'scale', values: { sharpness: 0.4 }, allowSdr: true };
  await assert.rejects(api.setProfileValue(id, '@host/video-shaders', JSON.stringify(choice)), /profile key/);
  await assert.rejects(api.getProfileValue(id, '@host/video-shaders'), /profile key/);
  await assert.rejects(video(), /consent/);
  assert.equal(active.size, 0);
  await temporary.write(choice);
  assert.deepEqual(await temporary.read(), choice);
  assert.deepEqual(await storage('web-' + secret).listKeys(), []);
  assert.equal((await normal.read()).allowSdr, false);
  await normal.write(choice);
  assert.deepEqual(await normal.read(), choice);
  assert.equal((await video()).active, true);
  assert.ok(active.has(tabId));
  const reopened = await createWebEngine(transport);
  assert.deepEqual(await reopened.shaderPreferences(id).read(), choice);
  assert.equal(await reopened.readerStorage(id, bookId).get('position'), '{"page":1}');
  await assert.rejects(reopened.readerStorage(secret, bookId).get('position'), /closed/);
  assert.equal((await reopened.shaderPreferences('default').read()).allowSdr, false);
  await assert.rejects(reopened.shaderPreferences(secret).read(), /closed/);
  await normal.write({ ...choice, allowSdr: false });
  assert.deepEqual(await normal.read(), { ...choice, allowSdr: false });
  assert.equal((await video()).active, true);
  await normal.write({ ...choice, allowSdr: false, preset: '' });
  assert.equal(active.size, 0);
  await assert.rejects(video(), /consent/);
  await normal.write(choice);
  await api.deleteProfile(id);
  assert.deepEqual(await storage('web-' + id).listKeys(), []);
  await api.ensureProfile(id, { label: 'New profile' });
  await assert.rejects(normal.write(choice), /closed/);
  await assert.rejects(persistentBook.set('position', '{"page":8}'), /closed/);
  assert.equal((await host.shaderPreferences(id).read()).allowSdr, false);
  await api.deleteProfile(secret);
  await assert.rejects(temporary.read(), /closed/);
});

test('a typed HTTP address on a non-default port retains its protocol and port', async () => {
  const { transport, pages } = environment();
  const { session } = await packaged(transport);
  const address = 'http://127.0.0.1:33171/start';
  const page = await session.executeAction('go', { address });
  assert.equal(pages.get(page.activeTabId!)?.url, address);
  assert.equal(page.controls?.chrome?.omnibox?.security, 'http');
  await session.dispose();
});

test('pending permission changes and repeated confirmations cannot race a download through the host', { timeout: 5000 }, async t => {
  const { transport, commands } = environment();
  const url = 'https://cdn.example/video.mkv', page = 'https://watch.example/film';
  const request = transport.request, started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  transport.downloadTargets = 'http';
  transport.request = async <T>(command: Record<string, unknown>) => {
    if (command.operation === 'setSitePermissions') { started.resolve(); await release.promise; }
    const result = await request<T>(command);
    return command.operation === 'read' ? { ...result, contextMenu: { media: url } } : result;
  };
  const host = await createWebEngine(transport), api = host.controller;
  const { tabId } = await api.openTab({ url: page });
  await host.present(tabId, { x: 0, y: 0, width: 400, height: 600 });
  await api.readTab(tabId);
  const updating = api.setSitePermissions('default', [{ origin: new URL(url).origin, downloads: false, popups: true }]);
  await started.promise;
  const blocked = assert.rejects(host.downloadTarget(tabId, url), /unavailable/);
  release.resolve();
  await Promise.all([updating, blocked]);
  assert.ok(!commands.some(item => item.operation === 'downloadTarget'));
  await api.setSitePermissions('default', []);
  await Promise.all([host.downloadTarget(tabId, url), assert.rejects(host.downloadTarget(tabId, url), /changed/)]);
  assert.equal(commands.filter(item => item.operation === 'downloadTarget').length, 1);
});

test('only the foreground hit can trigger a confirmed download and both origins must allow it', async () => {
  const { transport, commands, pages } = environment();
  transport.downloadTargets = 'http';
  const send = transport.request;
  const url = 'https://cdn.example/movie.mp4', page = 'https://watch.example/clip';
  const other = 'https://watch.example/season';
  transport.request = async <T>(command: Record<string, unknown>) => {
    const reply = await send<T>(command);
    return command.operation === 'read' ? { ...reply, contextMenu: { media: url, link: other } } : reply;
  };
  const host = await createWebEngine(transport);
  const api = host.controller;
  const { tabId } = await api.openTab({ url: page });
  await host.present(tabId, { x: 0, y: 0, width: 400, height: 600 });
  await assert.rejects(host.downloadTarget(tabId, url), /changed/);
  await api.readTab(tabId);
  await host.present(tabId, undefined, true);
  await assert.rejects(host.downloadTarget(tabId, url + '?query=1'), /changed/);
  for (const uri of [url, page]) {
    await api.setSitePermissions('default', [{ origin: new URL(uri).origin, downloads: false, popups: true }]);
    await assert.rejects(host.downloadTarget(tabId, url), /unavailable/);
  }
  await api.setSitePermissions('default', []);
  await host.downloadTarget(tabId, url);
  assert.deepEqual(commands.at(-1), { operation: 'downloadTarget', tabId, page, url });
  await assert.rejects(host.downloadTarget(tabId, url), /changed/);
  await api.readTab(tabId);
  await api.navigateTab(tabId, other);
  await assert.rejects(host.downloadTarget(tabId, other), /changed/);
  assert.equal(pages.get(tabId)?.url, other);
  await api.closeTab(tabId);
  const { session } = await packaged({ ...transport, downloadTargets: 'same-origin' });
  await session.executeAction('go', { address: page });
  const panel = (await session.getSnapshot()).controls?.panel;
  assert.equal(panel?.rows[0]?.actions.find(action => action.pageDownload)?.pageDownload?.url, other);
  assert.equal(panel?.rows[1]?.actions.some(action => action.pageDownload), false);
  await session.dispose();
});

test('download approvals are one-use host decisions tied to an operation and a live profile', async () => {
  const { transport, commands } = environment();
  const profileId = 'c'.repeat(32);
  const row = { id: 'a'.repeat(32), profileId, fileName: 'movie.mp4', receivedBytes: 1200, playableInClient: true,
    status: 'completed' as const, url: 'https://movie.example/' };
  const send = transport.request;
  let delay = false;
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const playing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  transport.request = async <T>(command: Record<string, unknown>, signal?: AbortSignal) => {
    if (command.operation === 'downloadFiles') {
      assert.ok(signal);
      if (delay) { started.resolve(); await finish.promise; assert.ok(signal.aborted); }
      return { items: [{ ...row, revision: 'd'.repeat(64), path: '/private/movie.mp4' }] } as T;
    }
    return send<T>(command);
  };
  const host = await createWebEngine(transport), api = host.controller;
  for (const key of ['inspectDownload', 'useDownload', 'openDownloadFolder']) assert.equal(key in api, false);
  await api.ensureProfile(profileId, { label: 'Original' });
  await assert.rejects(host.inspectDownload(row, 'read'));
  await assert.rejects(host.inspectDownload({ ...row, fileName: 'replaced.mp4' }, 'play'));
  const inspected = await host.inspectDownload(row, 'play');
  assert.equal('path' in inspected, false);
  assert.equal(Object.isFrozen(inspected), true);
  let accepts = 0;
  const act = async () => ++accepts;
  await assert.rejects(host.useDownload(inspected, 'delete', act));
  await assert.rejects(host.useDownload({ ...inspected }, 'play', act));
  assert.equal(await host.useDownload(inspected, 'play', act), 1);
  await assert.rejects(host.useDownload(inspected, 'play', act));
  const pending = await host.inspectDownload(row, 'delete');
  const current = await host.inspectDownload(row, 'play');
  const opening = host.useDownload(current, 'play', async () => {
    playing.resolve();
    await release.promise;
    assert.equal(current.signal.aborted, true);
  });
  delay = true;
  const selecting = host.inspectDownload(row, 'delete');
  await Promise.all([started.promise, playing.promise]);
  const removal = api.deleteProfile(profileId);
  assert.equal(pending.signal.aborted, true);
  assert.equal(current.signal.aborted, true);
  finish.resolve();
  await assert.rejects(selecting);
  assert.equal(commands.some(item => item.operation === 'deleteProfile'), false);
  release.resolve();
  await Promise.all([assert.rejects(opening), removal]);
  assert.equal(commands.filter(item => item.operation === 'deleteProfile').length, 1);
  delay = false;
  await api.ensureProfile(profileId, { label: 'Replacement' });
  await assert.rejects(host.useDownload(pending, 'delete', act));
  const next = await host.inspectDownload(row, 'delete');
  assert.notEqual(next.signal, pending.signal);
  assert.equal(await host.useDownload(next, 'delete', act), 2);
});

test('completed transfers are reconciled by handle, name and byte length after a cold launch', async () => {
  const { transport, storage } = environment();
  transport.downloadTargets = 'http';
  const send = transport.request;
  const record = { profileId: 'default', fileName: 'movie.mp4', url: 'https://media.example/movie',
    status: 'completed', receivedBytes: 1200, playableInClient: true };
  const files = ['a', 'b', 'c', 'd'].map(token => ({ ...record, id: token.repeat(32) }));
  await storage('web-default').set('downloads', JSON.stringify(files));
  transport.request = async <T>(command: Record<string, unknown>) => {
    if (command.operation === 'downloadFiles') return { items: [
      { ...files[0], revision: 'd'.repeat(64), path: '/private/movie.mp4' },
      { ...files[1], fileName: 'other.mp4' }, { ...files[2], receivedBytes: 1 },
    ] } as T;
    return send<T>(command);
  };
  const { controller } = await createWebEngine(transport);
  const verified = await controller.downloadFiles!('default', [files[0]!.id]);
  assert.deepEqual(verified, [{ id: files[0]!.id, fileName: record.fileName, receivedBytes: 1200, playableInClient: true }]);
  const { session } = await packaged(transport);
  const menu = await session.executeAction('panel', { name: 'downloads' });
  assert.deepEqual(menu.downloads.map(row => row.status), ['completed', 'missing', 'missing', 'missing']);
  assert.deepEqual(menu.controls?.panel?.rows.map(row => row.actions.some(action => action.download)), [true, false, false, false]);
  await session.dispose();
});

test('only the declared site can probe its own profile and the engine relays presence alone', async () => {
  const { manifest } = await portablePlugin('packages/plugins/source-bilibili/manifest.json');
  const authProbe = { origin: 'https://account.example.org', cookieNames: ['site_session'] };
  const webMatches = [{ matches: ['https://*.example.org/*'] }];
  assert.equal(validatePluginManifest({ ...manifest, webMatches, authProbe }).valid, false,
    'Moving a site to another origin must invalidate the old link declarations');
  const mediaLinks = [{ hosts: ['account.example.org'], path: '/video/', alphabet: 'digits' }];
  const valid = { ...manifest, webMatches, authProbe, mediaLinks };
  assert.ok(validatePluginManifest(valid).valid);
  for (const patch of [
    { origin: 'http://account.example.org' }, { origin: 'https://notexample.org' },
    { origin: 'https://example.org/' }, { origin: 'https://*.example.org' }, { origin: 'https://example.org:443' },
    { cookieNames: [] }, { cookieNames: ['bad=name'] }, { cookieNames: ['A', 'A'] }, { cookieNames: ['A; B'] },
    { cookieNames: Array.from({ length: 9 }, (_, i) => String(i)) }, { extra: 'unexpected' },
  ]) assert.equal(validatePluginManifest({ ...valid, authProbe: { ...authProbe, ...patch } }).valid, false);
  assert.equal(validatePluginManifest({ ...valid, webMatches: undefined }).valid, false);
  await assert.rejects(compileViewportPolicy(webMatches, async () => '', { ...authProbe, origin: 'https://other.example' }));
  const { transport, pages, commands } = environment();
  transport.viewportPolicy = await compileViewportPolicy(webMatches, async () => '', authProbe);
  transport.defaultContentMode = 'mobile';
  const send = transport.request;
  let unavailable = false;
  transport.request = async <T>(cmd: Record<string, unknown>) => {
    if (cmd.operation !== 'authentication') return send<T>(cmd);
    if (unavailable) throw Error('Closed');
    assert.deepEqual(Object.keys(cmd).sort(), ['operation', 'tabId']);
    return { authenticated: pages.get(String(cmd.tabId))?.profile === 'default', cookie: 'must stay native' } as T;
  };
  const { controller } = await createWebEngine(transport);
  const url = 'https://example.org/';
  const first = await controller.openTab({ url, ...{ authProbe: { origin: 'https://elsewhere.org' } } });
  assert.equal(first.authenticated, 'unknown');
  assert.equal(first.contentMode, 'mobile');
  assert.deepEqual(commands[0]?.authProbe, authProbe);
  const view = await controller.readTab(first.tabId);
  assert.equal(view.view.authenticated, true);
  assert.doesNotMatch(JSON.stringify(view), /cookie|must stay native|site_session/);
  const named = await controller.ensureProfile('a'.repeat(32), { label: 'New' });
  const second = await controller.openTab({ url, profileId: named.profileId, contentMode: 'hybrid-watch' });
  assert.equal(second.contentMode, 'hybrid-watch');
  assert.equal((await controller.readTab(second.tabId)).view.authenticated, false);
  unavailable = true;
  await controller.navigateTab(first.tabId, url + 'new');
  assert.equal((await controller.readTab(first.tabId)).view.authenticated, 'unknown');
  const browser = await createWebEngine({ ...transport, viewportPolicy: undefined });
  await assert.rejects(browser.controller.openTab({ url, contentMode: 'hybrid-watch' }));
});

test('memory saving preserves the open Find bar and its native cursor while other tabs sleep', async t => {
  const { transport, pages, commands } = environment();
  transport.performance = {
    initialization: '', async idle() { return true; },
    async status() { return { battery: true, hardware: true, preload: true, saving: false }; },
  };
  const request = transport.request, matches = { query: 'track', found: true, current: 321, total: 1152 };
  let searching: string | undefined;
  transport.request = async <T>(command: Record<string, unknown>) => {
    const response = await request<T>(command);
    if (command.operation === 'find') searching = String(command.tabId);
    if ((command.operation === 'clearMatches' || command.operation === 'close') && command.tabId === searching) searching = undefined;
    return command.operation === 'read' && command.tabId === searching ? { ...response, matches } : response;
  };
  const { session, registry } = await packaged(transport);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    await session.executeAction('preference', { profileId: 'default', key: 'memory', value: 'maximum' });
    const first = (await session.executeAction('go', { address: 'movie.example/start' })).activeTabId!;
    await session.getSnapshot();
    await session.executeAction('find');
    await session.executeAction('match', { text: matches.query });
    await session.getSnapshot();
    const second = (await session.executeAction('go', { address: 'movie.example/other', newTab: true })).activeTabId!;
    await session.getSnapshot();
    const background = async () => {
      await session.executeAction('panel', { name: 'new' });
      await session.getSnapshot();
      t.mock.timers.tick(300001);
      await session.getSnapshot();
    };
    const restore = async () => {
      await session.executeAction('select', { tabId: first });
      return (await session.getSnapshot()).controls!.chrome!.findBar!;
    };
    await background();
    assert.ok(pages.has(first) && !pages.has(second));
    assert.deepEqual((await restore()).result, matches);
    assert.equal(commands.filter(item => item.operation === 'find').length, 1);
    await session.executeAction('match', { text: '' });
    await background();
    const cleared = await restore();
    assert.equal(cleared.open, true);
    assert.equal(cleared.query, '');
    assert.equal(cleared.result, undefined);
    await session.executeAction('find');
    await background();
    assert.ok(!pages.has(first));
  } finally { await registry.disposeAll(); }
});

test('only idle unprotected tabs release their renderer and retain their stack', async t => {
  const { transport, pages, commands } = environment();
  let idle = false;
  transport.performance = {
    initialization: '/* lifecycle */', async idle() { return idle; },
    async status({ energy }) { return { battery: true, hardware: true, preload: true, saving: energy === 'unplugged' }; },
  };
  const { session, registry } = await packaged(transport);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const set = (key: string, value: string | boolean) => session.executeAction('preference', { profileId: 'default', key, value });
    await set('memory', 'maximum');
    await set('energy', 'unplugged');
    await set('hardware', false);
    const url = 'https://movie.example/start';
    const page = await session.executeAction('go', { address: url });
    const id = page.activeTabId!;
    assert.equal(commands.findLast(item => item.operation === 'open')?.hardwareAcceleration, false);
    assert.equal((await session.getSnapshot()).controls?.chrome?.savingPower, true);
    await session.executeAction('panel', { name: 'new' });
    await session.getSnapshot();
    t.mock.timers.tick(300001);
    await session.getSnapshot();
    assert.ok(pages.has(id));
    idle = true;
    t.mock.timers.tick(300001);
    const sleeping = await session.getSnapshot();
    assert.ok(!pages.has(id));
    assert.equal(sleeping.tabs.find(tab => tab.tabId === id)?.sleeping, true);
    assert.ok(sleeping.controls?.chrome?.reopenTab?.disabled);
    const restored = await session.executeAction('select', { tabId: id });
    assert.equal(restored.tabs[0]?.url, url);
    assert.equal(pages.size, 1);
    await session.executeAction('keepActive', { tabId: restored.activeTabId, site: 'movie.example' });
    await session.executeAction('panel', { name: 'new' });
    await session.getSnapshot();
    t.mock.timers.tick(300001);
    await session.getSnapshot();
    assert.ok(pages.has(restored.activeTabId!));
  } finally { await registry.disposeAll(); }
});

test('browser edits the real UA for each mode and restores the current engine defaults', async () => {
  const { transport, commands } = environment();
  transport.nativeUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/141 Safari/537.36 Edg/141 WebView2/141';
  const { session } = await packaged(transport);
  const last = () => commands.filter(command => command.operation === 'open').at(-1)!;
  const page = await session.executeAction('go', { address: 'https://movie.example/' });
  const profileId = page.activeProfileId;
  const original = String(last().userAgent);
  assert.ok(original.includes('Windows') && !original.includes('WebView2'));
  const settings = await session.executeAction('settings');
  const agents = settings.controls!.chrome!.preferences!.sections.flatMap(section => section.items)
    .flatMap(item => 'agent' in item ? [item.agent] : []);
  assert.equal(agents[1]!.value, original);
  assert.match(agents[0]!.value, /Android.*Mobile/);
  const edit = (key: string, value: string) => session.executeAction('preference', { key, value, profileId });
  for (const invalid of ['UA\r\nUnexpected: 1', 'A'.repeat(2049), 'bad\0value']) await assert.rejects(edit('desktopAgent', invalid));
  await edit('desktopAgent', 'Test/2');
  await edit('mobileAgent', 'Test Mobile/3');
  await session.executeAction('close', { tabId: settings.activeTabId });
  assert.equal(last().userAgent, 'Test/2');
  const next = await session.getSnapshot();
  await session.executeAction('contentMode', { tabId: next.activeTabId, site: 'movie.example', mode: 'mobile' });
  assert.equal(last().userAgent, 'Test Mobile/3');
  await edit('desktopAgent', '');
  await session.executeAction('go', { address: 'https://another.example/' });
  assert.equal(last().userAgent, original);
  await edit('siteVersion', 'mobile');
  await session.executeAction('go', { address: 'https://another.example/next' });
  assert.equal(last().userAgent, 'Test Mobile/3');
  await session.dispose();
});

test('mobile defaults and reset remove the device and build from both UA templates and new tabs', async () => {
  const { transport, commands } = environment();
  transport.defaultContentMode = 'mobile';
  transport.nativeUserAgent = 'Mozilla/5.0 (Linux; Android 15; Example (2025) Build/ABC; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/144.0.0.0 Mobile Safari/537.36';
  const { session } = await packaged(transport);
  const expected = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Mobile Safari/537.36';
  const last = () => commands.filter(command => command.operation === 'open').at(-1)?.userAgent;
  const page = await session.executeAction('go', { address: 'https://movie.example/' });
  assert.equal(last(), expected);
  const settings = await session.executeAction('settings');
  const agents = settings.controls!.chrome!.preferences!.sections.flatMap(section => section.items)
    .flatMap(item => 'agent' in item ? [item.agent] : []);
  assert.equal(agents[0]!.original, expected);
  assert.doesNotMatch(agents[1]!.original, /Example|Build|Android/);
  for (const value of ['Custom/1', '']) {
    await session.executeAction('preference', { key: 'mobileAgent', value, profileId: page.activeProfileId });
    await session.executeAction('close', { tabId: (await session.getSnapshot()).activeTabId });
    assert.equal(last(), value || expected);
    await session.executeAction('settings');
  }
  await session.dispose();
});

test('browser remembers each site layout in its own profile across renderer changes', async () => {
  const { transport, pages, storage } = environment();
  transport.defaultContentMode = 'mobile';
  const { session } = await packaged(transport);
  const first = await session.executeAction('go', { address: 'https://movies.example.org/start' });
  assert.equal(first.controls?.chrome?.contentMode, 'mobile');
  await session.getSnapshot();
  const request = first.controls!.chrome!.overflowSections.flatMap(group => group.actions)
    .find(action => action.label === 'Request desktop site')!;
  const desktop = await session.executeAction(request.id, request.payload);
  assert.equal(desktop.controls?.chrome?.contentMode, 'desktop');
  assert.equal(pages.size, 1);
  assert.equal(pages.has(first.activeTabId!), false);
  await assert.rejects(session.executeAction(request.id, request.payload));
  await session.getSnapshot();
  assert.equal((await session.executeAction('go', { address: 'https://news.example.org/' })).controls?.chrome?.contentMode, 'mobile');
  await session.getSnapshot();
  assert.equal((await session.executeAction('back')).controls?.chrome?.contentMode, 'desktop');
  const url = desktop.tabs[0]!.url;
  const privateTab = await session.executeAction('private', { url });
  assert.equal(privateTab.controls?.chrome?.contentMode, 'mobile');
  assert.equal(await storage('web-' + privateTab.activeProfileId).get('site-modes'), null);
  await session.dispose();
  const reopened = await packaged(transport);
  const restored = await reopened.session.getSnapshot();
  assert.equal(restored.controls?.chrome?.contentMode, 'desktop');
  const reset = restored.controls!.chrome!.overflowSections.flatMap(group => group.actions)
    .find(action => action.label === 'Use device default')!;
  const automatic = await reopened.session.executeAction(reset.id, reset.payload);
  assert.equal(automatic.controls?.chrome?.contentMode, 'mobile');
  assert.equal(await storage('web-default').get('site-modes'), '[]');
});

test('site link declarations are bounded, site-specific and open the requested page first', async () => {
  for (const [id, input, target] of [
    ['source-bilibili', 'BV1abcd12345', 'https://www.bilibili.com/video/BV1abcd12345/'],
    ['source-bilibili', 'av123', 'https://www.bilibili.com/video/av123/'],
    ['source-bilibili', 'ep123', 'https://www.bilibili.com/bangumi/play/ep123'],
    ['source-bilibili', 'ss123', 'https://www.bilibili.com/bangumi/play/ss123'],
    ['source-bilibili', 'Shared https://b23.tv/aB1x', 'https://b23.tv/aB1x'],
    ['source-bilibili', 'b23.tv/aB1x', 'https://b23.tv/aB1x'],
    ['source-youtube', 'Shared //youtu.be/XYZ01234567?t=21', 'https://m.youtube.com/watch?t=21&v=XYZ01234567'],
    ['source-youtube', 'youtu.be/XYZ01234567?t=21', 'https://m.youtube.com/watch?t=21&v=XYZ01234567'],
    ['source-youtube', 'https://youtu.be/XYZ01234567?t=21', 'https://m.youtube.com/watch?t=21&v=XYZ01234567'],
    ['source-youtube', 'https://www.youtube.com/shorts/XYZ01234567', 'https://m.youtube.com/shorts/XYZ01234567'],
  ] as const) {
    const program = await portablePlugin('packages/plugins/' + id + '/manifest.json');
    const { manifest } = program;
    const match = matchMediaLink(manifest.mediaLinks, input);
    assert.ok(match);
    for (const bad of ['BVtooShort', 'av0', 'ep-1', 'plain words', 'https://b23.tv.bad.test/abc',
      'https://youtube.com/watch?v=XYZ01234567&v=abc', 'https://m.youtube.com:8443/watch?v=XYZ01234567',
      'https://user:pass@www.bilibili.com/video/av123', 'https://youtu.be/XYZ01234567/path',
      'b23.tv/abc youtu.be/XYZ01234567', 'https://b23.tv/abc stream.test/path?secret=token',
      'bad.test/?redirect=https://b23.tv/abc', 'user@b23.tv/abc', '////b23.tv/abc',
      'https://b23.tv/abc https://youtu.be/XYZ01234567', 'https://accounts.google.com/watch?v=XYZ01234567']) {
      assert.equal(matchMediaLink(manifest.mediaLinks, bad), undefined, bad);
    }
    for (const change of [{ hosts: ['elsewhere.test'] }, { hosts: ['*.example.test'] }, { prefix: '', bare: true },
      { path: '/../../' }, { length: 0 }, { alphabet: '.*' }]) {
      assert.equal(validatePluginManifest({ ...manifest, mediaLinks: [{ ...manifest.mediaLinks![0], ...change }] }).valid, false);
    }
    const { transport, storage, commands } = environment(id);
    transport.defaultContentMode = 'mobile';
    transport.viewportPolicy = await compileViewportPolicy(manifest.webMatches!, async name => program.pageAssets.get(name)!.source,
      undefined, 'en-US', sitePlayerSource);
    const { controller } = await createWebEngine(transport);
    const module: WorkspacePlugin = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
    const registry = createPluginRuntimeRegistry([{ manifest, loadModule: async () => module }], {
      scopedWebEngine: () => controller, scopedStorage: (_plugin, slot) => storage(slot),
      availableHostCapabilities: new Set(['webEngine']),
    });
    await registry.setPluginEnabled(id, true);
    const session = await registry.openWorkspace(id, { initialMedia: match.input });
    assert.deepEqual(commands.filter(cmd => cmd.operation === 'open' || cmd.operation === 'navigate').map(cmd => cmd.url), [target]);
    await session.dispose();
  }
});

test('phone site workspaces use the shared player, independent profiles and automatic filters', async () => {
  for (const [id, home, phone, title] of [
    ['source-bilibili', 'https://www.bilibili.com/', 'hybrid-watch', 'Bilibili'],
    ['source-youtube', 'https://m.youtube.com/', 'mobile', 'YouTube'],
  ] as const) {
    const program = await portablePlugin('packages/plugins/' + id + '/manifest.json');
    const { manifest } = program;
    const { transport, pages, storage, commands } = environment(id);
    const send = transport.request;
    let authenticated: boolean | undefined;
    transport.defaultContentMode = 'mobile';
    transport.viewportPolicy = await compileViewportPolicy(manifest.webMatches!,
      async name => program.pageAssets.get(name)!.source, manifest.authProbe, 'en-US', sitePlayerSource);
    const adapter = manifest.webMatches!.find((rule: { playerAdapter?: string }) => rule.playerAdapter)?.playerAdapter;
    assert.ok(adapter);
    assert.doesNotMatch(program.pageAssets.get(adapter)!.source, /data-mm-osd|transport-row|playback-flash/);
    assert.equal(transport.viewportPolicy.initialization.split(sitePlayerSource).length, 2);
    await assert.rejects(compileViewportPolicy(manifest.webMatches!, async name => program.pageAssets.get(name)!.source),
      /requires the core player/);
    assert.equal(validatePluginManifest({ ...manifest, webMatches: manifest.webMatches!.map(
      (rule: { playerAdapter?: string }) => ({ ...rule, playerAdapter: 'undeclared.js' })) }).valid, false);
    transport.request = async <T>(cmd: Record<string, unknown>) => {
      if (cmd.operation === 'authentication') return { authenticated } as T;
      if (cmd.operation === 'setFilterRules') return { ruleCount: cmd.text ? 12 : 0 } as T;
      return send<T>(cmd);
    };
    const module: WorkspacePlugin = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
    const { controller } = await createWebEngine(transport);
    let fetches = 0;
    const registry = createPluginRuntimeRegistry([{ manifest, loadModule: async () => module }], {
      scopedWebEngine: () => controller, scopedStorage: (_plugin, slot) => storage(slot),
      availableHostCapabilities: new Set(['webEngine']),
      fetchSource: () => async url => {
        fetches++;
        const title = String(url).endsWith('/2.txt') ? 'AdGuard Base filter' : 'EasyList';
        return new Response('! Title: ' + title + '\n||tracker.example^');
      },
    });
    assert.equal(registry.listPlugins('workspace')[0]?.enabled, false);
    await registry.setPluginEnabled(id, true);
    const session = await registry.openWorkspace(id);
    const first = await session.getSnapshot();
    assert.equal(first.tabs[0]!.url, home);
    assert.equal(first.controls?.chrome?.contentMode, phone);
    assert.equal(first.controls?.chrome?.title, title);
    assert.equal(first.controls?.chrome?.omnibox, undefined);
    assert.equal(first.controls?.chrome?.tabs, undefined);
    assert.equal(first.controls?.chrome?.overflowSections[0]?.actions[0]?.label, 'Account');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetches, 1);
    authenticated = false;
    await session.executeAction('history');
    const signedOut = await session.getSnapshot();
    assert.equal(signedOut.controls?.chrome?.overflowSections[0]?.actions[0]?.emphasis, true);
    authenticated = true;
    await session.executeAction('home');
    const signedIn = await session.getSnapshot();
    assert.equal(signedIn.controls?.chrome?.overflowSections[0]?.actions[0]?.id, 'profiles');
    if (id === 'source-youtube') {
      const shared = await session.executeAction('go', { query: 'https://youtu.be/XYZ01234567?t=21' });
      assert.equal(shared.tabs[0]?.url, 'https://m.youtube.com/watch?t=21&v=XYZ01234567');
      await assert.rejects(session.executeAction('go', { query: 'https://youtube.com.example.org/watch' }));
      assert.equal((await session.executeAction('signIn')).tabs[0]?.url, home + 'signin');
      await session.executeAction('home');
    }
    const desktop = await session.executeAction('contentMode', { mode: 'desktop', tabId: first.activeTabId });
    assert.equal(desktop.controls?.chrome?.contentMode, 'desktop');
    assert.equal(await storage('web-default').get('site-mode'), 'desktop');
    assert.equal(pages.size, 1);
    const plain = await session.executeAction('original', { tabId: desktop.activeTabId, original: true });
    assert.equal(commands.findLast(c => c.operation === 'open')?.initialization, undefined);
    await session.executeAction('filters');
    await session.executeAction('subscription', { id: 'easylist' });
    assert.equal(fetches, 2);
    await session.executeAction('dismiss');
    const host = new URL(plain.tabs[0]!.url).hostname;
    const paused = await session.executeAction('toggleFilter', { tabId: plain.activeTabId, site: host });
    assert.equal(paused.tabs[0]?.adblockPaused, true);
    await session.executeAction('profiles');
    const other = await session.executeAction('create', { label: 'My other profile' });
    assert.equal(other.tabs[0]?.adblockPaused, false);
    assert.equal(other.controls?.chrome?.contentMode, phone);
    assert.equal(other.tabs[0]?.authenticated, 'unknown');
    assert.equal(pages.size, 1);
    await session.dispose();
  }
});
