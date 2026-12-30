import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDiscoveredSourcePlugins, createPluginRuntimeRegistry } from '../../packages/host-core/src/index.ts';
import { createScopedStorage, type KeyValueBackend, type SourcePluginConnectContext } from '../../packages/plugin-sdk/src/index.ts';
import { workspaceGrant } from '../../apps/web/src/workspace-grant.ts';

test('changing a package after discovery cannot transfer its identity, origins or asset grant', async () => {
  const manifest = { id: 'alternate-source', name: 'Installed source', version: '1.0.0', slot: 'source',
    entry: 'provider.mjs', networkOrigins: ['https://one.example'], sourceCapabilities: ['catalog', 'playback'],
    requiredHostCapabilities: ['tvRemote'] };
  const raw = { manifest, async loadModule() { return {}; } };
  const sources = () => buildDiscoveredSourcePlugins([raw], { availableHostCapabilities: new Set(['tvRemote']) });
  const [installed] = sources();
  const runtime = createPluginRuntimeRegistry([raw]);
  manifest.id = 'replacement';
  manifest.version = '2.0.0';
  manifest.requiredHostCapabilities.length = 0;
  manifest.networkOrigins.push('https://two.example');
  assert.equal(installed!.manifest.id, 'alternate-source');
  assert.equal(installed!.manifest.version, '1.0.0');
  assert.deepEqual(installed!.manifest.networkOrigins, ['https://one.example']);
  const [entry] = runtime.listPlugins();
  assert.equal(entry!.eligible, false);
  assert.deepEqual(entry!.missingHostCapabilities, ['tvRemote']);
  assert.ok(Object.isFrozen(entry!.manifest.networkOrigins));
  assert.throws(() => Object.assign(entry!.manifest.networkOrigins!, { 0: 'https://other.example' }), TypeError);
  await assert.rejects(runtime.setPluginEnabled('alternate-source', true), /unsupported/);
  assert.equal(sources()[0]!.manifest.id, 'replacement');
  const files = ['watch.js'];
  const sites = createPluginRuntimeRegistry([{
    manifest: { id: 'sites', name: 'Sites', version: '1.0.0', slot: 'workspace', entry: 'browser.mjs',
      requiredHostCapabilities: ['webEngine'], assets: files },
    async loadModule() { return {}; }, async readTextAsset(name) { return name; },
  }], { availableHostCapabilities: new Set(['webEngine']) });
  files.push('other.js');
  assert.equal(await sites.readPluginTextAsset('sites', 'watch.js'), 'watch.js');
  await assert.rejects(sites.readPluginTextAsset('sites', 'other.js'), /forbidden/);
  await sites.disposeAll();
});

test('disable drains an accepted write, discards queued mutations and keeps new slots independent', { timeout: 5000 }, async () => {
  const seen = new Map<string, SourcePluginConnectContext>();
  const data = new Map<string, string>(), mutations: string[] = [];
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const registry = createPluginRuntimeRegistry([{
    manifest: { id: 'messages', name: 'Messages', version: '1.0.0', slot: 'danmaku', entry: 'index.mjs' },
    async loadModule() { return {
      async fetchDanmakuComments(fp, context) { seen.set(fp.title, context); return []; },
    }; },
  }], { storageBackend: {
    get(key) { return data.get(key) ?? null; },
    async set(key, value) {
      mutations.push(value);
      if (value === 'old') { started.resolve(); await finish.promise; }
      if (value === 'broken') throw Error('unavailable');
      data.set(key, value);
    },
    delete(key) { mutations.push('deleted'); data.delete(key); },
    keys(prefix) { return [...data.keys()].filter(key => key.startsWith(prefix)); },
  } });
  const open = async (label: string, slot = 'one') => {
    await registry.fetchDanmaku('messages', { title: label }, {}, undefined, slot);
    return seen.get(label)!.storage;
  };
  const original = await open('initial');
  const writing = assert.rejects(original.set('value', 'old'), /forbidden/);
  await started.promise;
  const abandoned = assert.rejects(original.delete('value'), /forbidden/);
  let disabled = false;
  const retirement = registry.setPluginEnabled('messages', false).then(() => { disabled = true; });
  await Promise.all([writing, abandoned]);
  await registry.setPluginEnabled('messages', true);
  const fresh = await open('new');
  const reading = fresh.get('value');
  const saving = fresh.set('value', 'new');
  const separate = await open('separate', 'two');
  await separate.set('value', 'independent');
  assert.equal(await separate.get('value'), 'independent');
  assert.deepEqual(mutations, ['old', 'independent']);
  assert.equal(disabled, false);
  finish.resolve();
  await retirement;
  assert.equal(await reading, 'old');
  await saving;
  assert.deepEqual(mutations, ['old', 'independent', 'new']);
  assert.equal(await fresh.get('value'), 'new');
  await assert.rejects(original.listKeys(), /forbidden/);
  await assert.rejects(fresh.set('value', 'broken'), /unavailable/);
  await fresh.delete('value');
  assert.deepEqual(await fresh.listKeys(), []);
  await registry.disposeAll();
});

test('a replaced catalog cannot reopen and only its own slot waits for an accepted write', { timeout: 5000 }, async () => {
  for (const scoped of [false, true]) {
    const data = new Map<string, string>(), writes: string[] = [];
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const backend: KeyValueBackend = {
      get(key) { return data.get(key) ?? null; },
      async set(key, value) {
        writes.push(value);
        if (value === 'old') { started.resolve(); await finish.promise; }
        data.set(key, value);
      },
      delete(key) { data.delete(key); },
      keys(prefix) { return [...data.keys()].filter(key => key.startsWith(prefix)); },
    };
    const options = scoped ? { scopedStorage: (id: string, slot: string) => createScopedStorage(backend, id, slot) }
      : { storageBackend: backend };
    const install = (version: string, separate = false) => {
      const contexts = new Map<string, SourcePluginConnectContext>();
      const registry = createPluginRuntimeRegistry([{
        manifest: { id: 'alternate-messages', name: 'Messages', version, slot: 'danmaku', entry: 'index.mjs' },
        async loadModule() { return {
          async fetchDanmakuComments(fp, context) { contexts.set(fp.title, context); return []; },
        }; },
      }], separate ? {} : options);
      async function open(slot: string) {
        await registry.fetchDanmaku('alternate-messages', { title: slot }, {}, undefined, slot);
        return contexts.get(slot)!;
      }
      return { registry, open };
    };
    const previous = install('1.0.0');
    const first = await previous.open('one');
    let reentrant: Promise<void> | undefined;
    first.signal!.addEventListener('abort', () => {
      reentrant = assert.rejects(previous.registry.setPluginEnabled('alternate-messages', true), /forbidden/);
    }, { once: true });
    const pending = assert.rejects(first.storage.set('value', 'old'), /forbidden/);
    await started.promise;
    const closing = previous.registry.disposeAll();
    assert.equal(previous.registry.disposeAll(), closing);
    assert.ok(reentrant);
    await Promise.all([pending, reentrant]);
    const current = install('2.0.0'), other = install('2.0.0', true);
    const same = (await current.open('one')).storage;
    const read = same.get('value');
    const write = same.set('value', 'new');
    await (await current.open('two')).storage.set('value', 'separate');
    await (await other.open('one')).storage.set('value', 'other');
    assert.deepEqual(writes, ['old', 'separate']);
    finish.resolve();
    await closing;
    assert.equal(await read, 'old');
    await write;
    assert.equal(await same.get('value'), 'new');
    assert.deepEqual(writes, ['old', 'separate', 'new']);
    await assert.rejects(previous.open('one'), /forbidden/);
    await assert.rejects(previous.registry.setPluginEnabled('alternate-messages', true), /forbidden/);
    await Promise.all([current.registry.disposeAll(), other.registry.disposeAll()]);
  }
});

test('request cancellation and grant revocation both reach the transport, including an open response', async () => {
  const grant = new AbortController();
  const signals: AbortSignal[] = [];
  const registry = createPluginRuntimeRegistry([{
    manifest: { id: 'channel', name: 'Channel', slot: 'danmaku', version: '1.0.0', entry: 'index.mjs',
      networkOrigins: ['https://media.example'] },
    async loadModule() { return { async fetchDanmakuComments(_fp, context) {
      const request = new AbortController();
      await context.fetch!(new Request('https://media.example/first', { signal: request.signal }));
      await context.fetch!('https://media.example/second', { signal: new AbortController().signal });
      await context.fetch!('https://media.example/third');
      request.abort();
      return [];
    } }; },
  }], {
    playbackGrant: () => grant.signal,
    fetchSource: () => async (_input, options) => {
      assert.ok(options?.signal);
      signals.push(options.signal);
      return new Response('open');
    },
  });
  await registry.setPluginEnabled('channel', true);
  await registry.fetchDanmaku('channel', { title: 'one' });
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false, false]);
  grant.abort();
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true, true]);
  await assert.rejects(registry.fetchDanmaku('channel', { title: 'two' }), /forbidden/);
  await registry.disposeAll();
});

test('a browser uses only enabled site players and a removed package cannot revive its old viewport', async () => {
  const reads: string[] = [];
  const delayed = Promise.withResolvers<string>();
  const entry = (id: string, player = false, enabled = false) => ({
    manifest: { id, name: id, slot: 'workspace', version: '1.0.0', entry: 'index.mjs',
      defaultEnabled: enabled, requiredHostCapabilities: ['webEngine'],
      ...(player ? { assets: ['watch.js', 'page.js', 'watch.css'],
        webMatches: [{ matches: ['https://' + id + '.example/*'], jsAssets: ['watch.js', 'page.js'],
          cssAssets: ['watch.css'], playerAdapter: 'watch.js', mediaHosts: ['cdn.example'] }] } : {}) },
    async loadModule() { throw Error('A shared adapter must not start a site worker'); },
    async readTextAsset(path: string) {
      reads.push(id + '/' + path);
      return path === 'watch.css' ? delayed.promise : id + ':' + path;
    },
  });
  const browser = entry('independent-browser', false, true);
  const site = entry('independent-site', true);
  const other = entry('second-site', true);
  const install = (...entries: typeof browser[]) => createPluginRuntimeRegistry(entries, {
    availableHostCapabilities: new Set(['webEngine']),
  });
  const registry = install(browser, site, other);
  const owner = new AbortController();
  const open = () => workspaceGrant(registry, 'independent-browser', owner.signal);
  const bare = open();
  assert.deepEqual(bare.rules, []);
  await assert.rejects(bare.read('independent-site/watch.js'), /forbidden/);
  assert.throws(() => workspaceGrant(registry, 'independent-site', owner.signal), /unavailable/);
  assert.deepEqual(reads, []);
  await registry.setPluginEnabled('independent-site', true);
  const active = open();
  assert.deepEqual(active.rules.map(rule => rule.jsAssets), [['independent-site/watch.js']]);
  assert.deepEqual(active.rules[0]?.cssAssets, ['independent-site/watch.css']);
  await assert.rejects(active.read('independent-site/page.js'), /forbidden/);
  await assert.rejects(active.read('second-site/watch.js'), /forbidden/);
  assert.equal(await active.read('independent-site/watch.js'), 'independent-site:watch.js');
  await registry.setPluginEnabled('second-site', true);
  const both = open();
  assert.equal(await both.read('second-site/watch.js'), 'second-site:watch.js');
  const separate = workspaceGrant(registry, 'second-site', owner.signal);
  assert.deepEqual(separate.rules, []);
  const pending = active.read('independent-site/watch.css');
  await registry.setPluginEnabled('independent-site', false);
  await registry.setPluginEnabled('independent-site', true);
  delayed.resolve('must not become visible');
  await assert.rejects(pending);
  assert.ok(active.signal.aborted && both.signal.aborted);
  assert.ok(!bare.signal.aborted && !separate.signal.aborted);
  await assert.rejects(active.read('independent-site/watch.js'));
  const reactivated = open();
  await registry.disposeAll();
  const removed = install(browser);
  assert.deepEqual(workspaceGrant(removed, 'independent-browser', owner.signal).rules, []);
  await removed.disposeAll();
  const replacement = install(browser, site);
  await replacement.setPluginEnabled('independent-site', true);
  const fresh = workspaceGrant(replacement, 'independent-browser', owner.signal);
  assert.ok(reactivated.signal.aborted);
  await assert.rejects(reactivated.read('independent-site/watch.js'));
  assert.equal(await fresh.read('independent-site/watch.js'), 'independent-site:watch.js');
  await fresh.verify(async ids => {
    assert.deepEqual(ids, ['independent-browser', 'independent-site']);
    return [['independent-browser', null, 0], ['independent-site', true, 3]];
  });
  await assert.rejects(fresh.verify(async () => [
    ['independent-browser', null, 0], ['independent-site', true, 4],
  ]), /revoked/);
  assert.ok(fresh.signal.aborted);
  const stale = workspaceGrant(replacement, 'independent-browser', owner.signal);
  await assert.rejects(stale.verify(async () => [
    ['independent-browser', null, 0], ['independent-site', null, 4],
  ]), /revoked/);
  assert.ok(stale.signal.aborted);
  await replacement.disposeAll();
});

test('all general browsers keep their own tools and private window target regardless of package order', async () => {
  const entry = (id: string, overrides: Record<string, unknown> = {}) => ({
    manifest: { id, name: id, slot: 'workspace', version: '1.0.0', entry: 'index.mjs',
      requiredHostCapabilities: ['webEngine'], ...overrides },
    async loadModule() { throw Error('Selecting a browser must not start a worker'); },
  });
  const registry = createPluginRuntimeRegistry([
    entry('site', { webMatches: [{ matches: ['https://video.example/*'] }] }),
    entry('no-view', { requiredHostCapabilities: [] }),
    entry('unsupported', { requiredHostCapabilities: ['webEngine', 'tvRemote'] }),
    entry('primary'), entry('secondary'),
  ], { availableHostCapabilities: new Set(['webEngine']) });
  assert.equal(registry.listPlugins('workspace').length, 5);
  assert.equal(registry.browserWorkspace(), 'primary');
  for (const id of ['site', 'no-view', 'unsupported', 'missing']) assert.equal(registry.browserWorkspace(id), undefined);
  assert.equal(registry.browserWorkspace('secondary'), 'secondary');
  const first = registry.workspaceLifetime('primary'), second = registry.workspaceLifetime('secondary');
  await registry.setPluginEnabled('secondary', false);
  assert.ok(second.aborted);
  assert.ok(!first.aborted);
  assert.equal(registry.browserWorkspace('secondary'), undefined);
  assert.throws(() => registry.workspaceLifetime('secondary'), /forbidden/);
  await registry.setPluginEnabled('secondary', true);
  assert.notEqual(registry.workspaceLifetime('secondary'), second);
  assert.equal(registry.browserWorkspace('secondary'), 'secondary');
  await registry.setPluginEnabled('primary', false);
  assert.equal(registry.browserWorkspace(), 'secondary');
  assert.equal(registry.browserWorkspace('primary'), undefined);
});

test('disabling a provider retires outstanding calls and revokes their storage even after reactivation', async () => {
  const started = Promise.withResolvers<SourcePluginConnectContext>();
  const delayed = Promise.withResolvers<never[]>();
  const registry = createPluginRuntimeRegistry([{
    manifest: { id: 'notes', name: 'Notes', slot: 'danmaku', version: '1.0.0', entry: 'index.mjs' },
    async loadModule(signal) {
      return {
        async fetchDanmakuComments(fp, context) {
          assert.equal(context.signal, signal);
          if (fp.title === 'first') {
            await context.storage.set('value', 'before');
            started.resolve(context);
            return delayed.promise;
          }
          assert.equal(await context.storage.get('value'), 'before');
          return [];
        },
      };
    },
  }]);
  const pending = registry.fetchDanmaku('notes', { title: 'first' });
  const previous = await started.promise;
  const rejected = assert.rejects(pending, /forbidden/);
  await registry.setPluginEnabled('notes', false);
  await registry.setPluginEnabled('notes', true);
  assert.equal(previous.signal?.aborted, true);
  await rejected;
  await assert.rejects(previous.storage.set('value', 'stale'), /forbidden/);
  delayed.resolve([]);
  assert.deepEqual(await registry.fetchDanmaku('notes', { title: 'next' }), []);
});

test('workspace opening is shared per slot and a retired session cannot replace its successor', async () => {
  const first = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), retired = Promise.withResolvers<void>();
  let opened = 0;
  const closed: number[] = [];
  const snapshot = { activeProfileId: 'default', profiles: [], tabs: [], bookmarks: [], history: [], downloads: [] };
  const registry = createPluginRuntimeRegistry([{
    manifest: { id: 'workspace', name: 'Workspace', slot: 'workspace', version: '1.0.0',
      requiredHostCapabilities: ['webEngine'], entry: 'index.mjs' },
    async loadModule() {
      return {
        async openWorkspace() {
          const id = ++opened;
          if (id === 1) { first.resolve(); await finish.promise; }
          return {
            async getSnapshot() { return snapshot; },
            async executeAction() { return snapshot; },
            async dispose() { closed.push(id); if (id === 1) retired.resolve(); },
          };
        },
      };
    },
  }], { availableHostCapabilities: new Set(['webEngine']) });
  const open = (slot = 'one') => registry.openWorkspace('workspace', {}, slot);
  const old = [open(), open()].map(p => assert.rejects(p, /forbidden/));
  await first.promise;
  assert.equal(opened, 1);
  await registry.setPluginEnabled('workspace', false);
  await Promise.all(old);
  await registry.setPluginEnabled('workspace', true);
  const [successor, duplicate, other] = await Promise.all([open(), open(), open('two')]);
  assert.equal(successor, duplicate);
  assert.notEqual(successor, other);
  finish.resolve();
  await retired.promise;
  assert.deepEqual(closed, [1]);
  assert.equal(await open(), successor);
  await registry.disposeAll();
  await assert.rejects(open(), /forbidden/);
  assert.deepEqual(closed.sort(), [1, 2, 3]);
});
