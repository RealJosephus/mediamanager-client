import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { buildDiscoveredSourcePlugins } from '../../packages/host-core/src/index.ts';
import { isolatedSourceModule } from '../../packages/host-core/src/source-runtime.ts';
import { sourceEndpoint } from '../../packages/host-core/src/source-endpoint.mjs';
import { createMemoryBackend, localizeConnectionGuide, validatePluginManifest,
  type SourceConnectionPage, type SourcePlugin } from '../../packages/plugin-sdk/src/index.ts';

const manifest: SourcePlugin['manifest'] = { id: 'public-form', name: 'Test source', slot: 'source', version: '1.0.0',
  entry: 'index.mjs', sourceCapabilities: ['connectionFlow', 'playback'] };
const request = { id: 'operation', pluginId: manifest.id, address: 'https://sample.invalid/base/', deviceId: 'player' };
const address = 'https://sample.invalid/base';
const page: SourceConnectionPage = { title: 'Help', submitLabel: 'Continue', schema: { version: 1, sections: [
  { id: 'access', title: 'Identification', fields: [
    { id: 'user', label: 'User', kind: 'text', required: true },
    { id: 'proof', label: 'Proof', kind: 'secret', visibleWhen: { fieldId: 'user', equals: 'other' } },
  ] },
] } };
function provider(beginConnectionFlow: NonNullable<SourcePlugin['beginConnectionFlow']>): SourcePlugin {
  return { manifest, beginConnectionFlow, async connect() { throw Error('A flow must never sign in'); } };
}

test('standalone connection pages have separate volatile storage and consume each reviewed revision once', async () => {
  const backend = createMemoryBackend();
  const next = Promise.withResolvers<SourceConnectionPage>();
  let closed = 0, disposed = 0, submitted = 0, refreshed = 0;
  const source = provider(async context => {
    assert.equal(context.address, 'https://sample.invalid/base');
    assert.equal(context.deviceId, request.deviceId);
    assert.equal(await context.storage.get('pending'), null);
    await context.storage.set('pending', 'private');
    return { page: { ...page, privateProof: 'private' }, dispose() { disposed++; },
      async poll(signal) {
        assert.ok(!signal.aborted);
        refreshed++;
        return { title: 'Done' };
      },
      async submit(values) {
        submitted++;
        if (submitted === 1) {
          assert.deepEqual(values, { user: 'one' });
          return next.promise;
        }
        assert.deepEqual(values, {});
        assert.equal(await context.storage.get('pending'), 'private');
        return { title: 'Running', submitLabel: 'Refresh', pollIntervalMs: 2000 };
      } };
  });
  const module = isolatedSourceModule(manifest, (access, context) => {
    assert.ok(access.inSlot(new URL('https://sample.invalid/base/form')));
    assert.equal(access.inSlot(new URL('https://sample.invalid/other/form')), false);
    const invoke = sourceEndpoint(source, context.storage, () => undefined, () => undefined);
    const lifetime = new AbortController();
    return { lifetime: lifetime.signal, async call<T>(method: string, ...args: unknown[]) {
      return await invoke(method, args) as T;
    }, async close() { lifetime.abort(); closed++; }, download() { throw Error('Unexpected download'); } };
  });
  const discovered = buildDiscoveredSourcePlugins([{ manifest, async loadModule() { return module; } }]);
  assert.equal(discovered.length, 1);
  const hub = createLibraryHub(discovered, '1', { storageBackend: backend });
  await assert.rejects(hub.beginConnectionFlow({ ...request, address: 'https://private@sample.invalid' }), /address/);
  const first = await hub.beginConnectionFlow(request);
  assert.deepEqual(first, { ...page, address, revision: 1 });
  await assert.rejects(hub.beginConnectionFlow(request), /request/);
  Object.assign(first.schema!.sections[0]!.fields[0]!, { required: false });
  await assert.rejects(hub.submitConnectionFlow(request.id, 1, {}));
  const pending = hub.submitConnectionFlow(request.id, 1, { user: 'one', proof: 'hidden', ignored: 'private' });
  await assert.rejects(hub.submitConnectionFlow(request.id, 1, { user: 'two' }), /configuration-changed/);
  next.resolve({ title: 'Review', submitLabel: 'Confirm' });
  assert.deepEqual(await pending, { title: 'Review', address, revision: 2, submitLabel: 'Confirm' });
  await assert.rejects(hub.submitConnectionFlow(request.id, 1, { user: 'two' }), /configuration-changed/);
  assert.deepEqual(await hub.submitConnectionFlow(request.id, 2, { user: 'discarded' }),
    { title: 'Running', address, revision: 3, submitLabel: 'Refresh', pollIntervalMs: 2000 });
  await assert.rejects(hub.submitConnectionFlow(request.id, 2, {}), /configuration-changed/);
  assert.deepEqual(await hub.submitConnectionFlow(request.id, 3, {}), { title: 'Done', address, revision: 4 });
  await assert.rejects(hub.submitConnectionFlow(request.id, 3, {}), /configuration-changed/);
  assert.equal(refreshed, 1);
  assert.equal(submitted, 2);
  assert.equal(disposed, 1);
  assert.equal(closed, 1);
  assert.deepEqual((await hub.listSlots()).slots, []);
  assert.deepEqual(await backend.keys(''), []);
  await hub.beginConnectionFlow(request);
  await hub.close();
  assert.equal(disposed, 2);
  assert.equal(closed, 2);
});

test('connection forms abort on disable, discard late activations and never replay uncertain writes', async () => {
  let disposed = 0, writes = 0;
  const opened = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let delayed = false;
  const source = provider(async context => {
    if (delayed) {
      opened.resolve();
      await finish.promise;
      assert.equal(context.signal?.aborted, true);
    }
    return { page, dispose() { disposed++; }, async submit(values, signal) {
      writes++;
      if (values.user === 'lost') throw Error('response');
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { title: 'Late response' };
    } };
  });
  const hub = createLibraryHub([source], '1');
  await hub.beginConnectionFlow(request);
  await assert.rejects(hub.submitConnectionFlow(request.id, 1, { user: 'lost' }), /response/);
  await assert.rejects(hub.submitConnectionFlow(request.id, 1, { user: 'lost' }), /configuration-changed/);
  assert.equal(writes, 1);
  await hub.beginConnectionFlow(request);
  const interrupted = assert.rejects(hub.submitConnectionFlow(request.id, 1, { user: 'abort' }), /closed/);
  await hub.setPluginEnabled(manifest.id, false);
  await interrupted;
  assert.equal(disposed, 2);
  await assert.rejects(hub.beginConnectionFlow(request), /forbidden/);
  await hub.setPluginEnabled(manifest.id, true);
  delayed = true;
  const cancelled = assert.rejects(hub.beginConnectionFlow(request), /closed/);
  await opened.promise;
  await hub.cancelConnectionFlow(request.id);
  finish.resolve();
  await cancelled;
  await hub.close();
  assert.equal(disposed, 3);
});

test('reading a source guide needs no address, session, network or plugin code', async () => {
  const topic = { id: 'first', title: 'First steps', steps: ['start'] };
  const step = { text: 'Start on the host', example: 'service start' };
  const guide = { title: 'Help', topics: [topic], steps: { start: step },
    i18n: { 'de-DE': { title: 'Hilfe', 'step.start': 'Auf dem Server starten' } } };
  const source = provider(async () => { throw Error('Unexpected connection'); });
  const plugin = { ...manifest, connectionGuide: guide };
  assert.equal(validatePluginManifest(plugin).valid, true);
  const expanded = { ...guide, details: { label: 'Details', from: 'start' },
    topics: [{ ...topic, steps: ['intro', 'start'] }], steps: { ...guide.steps, intro: { text: 'Get started' } },
    i18n: { 'de-DE': { details: 'Anleitung' } } };
  assert.equal(validatePluginManifest({ ...plugin, connectionGuide: expanded }).valid, true);
  assert.deepEqual(localizeConnectionGuide(expanded, 'de-DE').topics[0]?.details, { label: 'Anleitung', at: 1 });
  const hub = createLibraryHub([{ ...source, manifest: plugin }], '1', { fetchSource() { throw Error('Unexpected request'); } });
  try {
    const info = (await hub.listPlugins()).find(row => row.id === plugin.id)!;
    assert.deepEqual(localizeConnectionGuide(info.connectionGuide!, 'de-DE'), {
      title: 'Hilfe', topics: [{ ...topic, steps: [{ id: 'start', text: 'Auf dem Server starten', example: step.example }] }],
    });
  } finally { await hub.close(); }
  for (const patch of [
    { title: '  ' }, { topics: [] }, { topics: [topic, topic] }, { topics: [{ ...topic, steps: ['missing'] }] },
    { details: { from: 'start', label: 'Details' } }, { details: { from: 'unknown', label: 'Details' } },
    { topics: [{ ...topic, steps: ['start', 'start'] }] }, { steps: { start: { ...step, action: 'submit' } } },
    { steps: { start: { ...step, example: 'first\nsecond' } } }, { steps: { start: { ...step, example: 'skip\u202e' } } },
    { i18n: { en: { title: 'hidden\u0000' } } }, { i18n: { en: { 'step.unknown': 'missing' } } },
    { i18n: { en: { 'step.start': 'x'.repeat(1201) } } }, { url: 'https://other.invalid' },
  ]) assert.equal(validatePluginManifest({ ...plugin, connectionGuide: { ...guide, ...patch } }).valid, false);
  assert.equal(validatePluginManifest({ ...plugin, sourceCapabilities: undefined, slot: 'workspace' }).valid, false);
});

test('a guide action can only use its current administrative slot and its own read-only session', async () => {
  const topic = { id: 'connect', title: 'Manage this server', steps: ['start'], action: { label: 'Open' } };
  const plugin: SourcePlugin['manifest'] = { ...manifest, sourceCapabilities: ['connectionFlow', 'declarativeAdmin'],
    connectionGuide: { title: 'Help', topics: [topic], steps: { start: { text: 'Start on this server' } } } };
  assert.equal(validatePluginManifest(plugin).valid, true);
  assert.equal(validatePluginManifest({ ...plugin, connectionGuide: { ...plugin.connectionGuide,
    topics: [{ ...topic, action: { label: 'Open', address: 'http://127.0.0.1:18500' } }] } }).valid, false);
  assert.equal(validatePluginManifest({ ...plugin, sourceCapabilities: ['connectionFlow'] }).valid, false);
  let count = 0;
  const source: SourcePlugin = { manifest: plugin,
    async connect(_values, context) {
      await context.storage.set('private', 'session');
      return { serverId: 'home', serverName: 'Server', address: request.address, userId: 'admin', playable: true,
        async signOut() {}, async loadAdminState() { return { schema: page.schema!, values: {}, baselineSnapshot: {} }; } };
    },
    async beginConnectionFlow(context) {
      count++;
      assert.equal(context.guideTopic, topic.id);
      assert.equal(context.address, 'https://sample.invalid/base');
      assert.equal(await context.storage.get('private'), 'session');
      await assert.rejects(context.storage.set('private', 'no'), /forbidden/);
      return { page: { title: 'Reviewed' }, async submit() { throw Error('unexpected'); } };
    } };
  const hub = createLibraryHub([source], '1');
  try {
    const slot = await hub.connectSlot({ pluginId: plugin.id, deviceId: request.deviceId, values: { address: request.address } });
    const view = await hub.loadAdminView(slot.slotId);
    const input = { ...request, guideTopic: topic.id, admin: { slotId: slot.slotId, revision: view.revision } };
    await assert.rejects(hub.beginConnectionFlow({ ...input, admin: undefined }), /forbidden/);
    await assert.rejects(hub.beginConnectionFlow({ ...input, guideTopic: 'unknown' }), /forbidden/);
    await assert.rejects(hub.beginConnectionFlow({ ...input, address: 'https://other.invalid' }), /forbidden/);
    await assert.rejects(hub.beginConnectionFlow({ ...input, deviceId: 'other' }), /forbidden/);
    assert.equal(count, 0);
    assert.equal((await hub.beginConnectionFlow(input)).title, 'Reviewed');
    assert.equal(count, 1);
  } finally { await hub.close(); }
});

test('connection presentation preserves the plain review and can only annotate declared actions', async () => {
  const options = ['new', 'existing'].map(value => ({ value, label: value }));
  const blocks = [{ kind: 'path' as const, label: 'Destination', text: '/movies' }];
  const choiceHints = [{ icon: 'folder' as const, primary: true }, { icon: 'server' as const, description: 'Existing server' }];
  const page: SourceConnectionPage = { title: 'Choose', submitLabel: 'Continue', choiceButtons: true, choiceHints,
    description: 'Destination\n/movies', blocks, schema: { version: 1, sections: [{ id: 'home', title: 'Home', fields: [
      { id: 'start', kind: 'select', label: 'Start', required: true, options },
    ] }] } };
  for (const change of [{ choiceHints: choiceHints.slice(1) }, { choiceButtons: false },
    { backChoice: 'missing' }, { backChoice: 'new' }, { backChoice: 'existing' },
    { backChoice: 'existing', choiceHints: undefined, choiceButtons: false },
    { choiceHints: [choiceHints[0], choiceHints[0]] }, { choiceHints: [choiceHints[0], { icon: 'https://example.test' }] },
    { description: 'Hidden decision' }, { blocks: [{ kind: 'html', label: 'Destination', text: '/movies' }] }]) {
    const invalid = createLibraryHub([provider(async () => ({
      page: { ...page, ...change } as SourceConnectionPage, async submit() { throw Error('Must never submit'); },
    }))], '1');
    try { await assert.rejects(invalid.beginConnectionFlow(request), /response/); } finally { await invalid.close(); }
  }
  const parent: SourceConnectionPage = { ...page, backChoice: 'existing', blocks: undefined, choiceHints: undefined };
  const hub = createLibraryHub([provider(async () => ({ page, async submit() { return parent; } }))], '1');
  try {
    const first = await hub.beginConnectionFlow(request);
    assert.ok(blocks[0]);
    blocks[0].text = 'Changed';
    choiceHints.reverse();
    assert.equal(first.blocks?.[0]?.text, '/movies');
    assert.equal(first.choiceHints?.[0]?.icon, 'folder');
    const next = await hub.submitConnectionFlow(request.id, first.revision, { start: 'existing' });
    assert.equal(next.backChoice, 'existing');
  } finally { await hub.close(); }
});

test('direct choices submit one explicit option and cannot conceal other inputs', async () => {
  const options = ['new', 'existing', 'restore'].map(value => ({ value, label: value }));
  const field = { id: 'start', kind: 'select' as const, label: 'Start', required: true, options };
  const entry: SourceConnectionPage = { title: 'Choose', submitLabel: 'Continue', choiceButtons: true,
    schema: { version: 1, sections: [{ id: 'home', title: 'Home', fields: [field] }] } };
  const hub = createLibraryHub([provider(async () => ({ page: entry, async submit(values) {
    assert.deepEqual(values, { start: 'restore' });
    return { title: 'Ready', returnToSignIn: true };
  } }))], '1');
  try {
    const first = await hub.beginConnectionFlow(request);
    assert.equal(first.choiceButtons, true);
    const finished = await hub.submitConnectionFlow(request.id, first.revision, { start: 'restore' });
    assert.equal(finished.title, 'Ready');
    assert.equal(finished.returnToSignIn, true);
    await assert.rejects(hub.submitConnectionFlow(request.id, first.revision, { start: 'new' }), /configuration-changed/);
  } finally { await hub.close(); }
  for (const fields of [[field, { id: 'extra', kind: 'secret' as const, label: 'Extra' }],
    [{ ...field, required: false }], [{ ...field, options: options.slice(0, 1) }],
    [{ ...field, options: options.map(option => ({ ...option, disabled: true })) }],
    [{ ...field, options: Array.from({ length: 7 }, (_, i) => ({ label: String(i), value: String(i) })) }]]) {
    const invalid = createLibraryHub([provider(async () => ({
      page: { ...entry, schema: { version: 1, sections: [{ id: 'home', title: 'Home', fields }] } },
      async submit() { throw Error('Must never submit'); },
    }))], '1');
    try { await assert.rejects(invalid.beginConnectionFlow(request), /response/); } finally { await invalid.close(); }
  }
});

test('a form can go back without providing or forwarding a password', async () => {
  const action = { id: 'decision', kind: 'select' as const, label: 'Action', required: true, defaultValue: 'submit',
    options: [{ label: 'Submit', value: 'submit' }, { label: 'Back', value: 'back' }] };
  const secret = { id: 'password', kind: 'secret' as const, label: 'Password', required: true };
  for (const gated of [false, true]) {
    const fields = [action, { ...secret, ...gated && { visibleWhen: { fieldId: 'decision', equals: 'submit' } } }];
    const hub = createLibraryHub([provider(async () => ({
      page: { title: 'Account', submitLabel: 'Submit', formButtons: true, details: { label: 'Details', text: 'Example' },
        schema: { version: 1, sections: [{ id: 'account', title: 'Account', fields }] } },
      async submit(values) {
        assert.deepEqual(values, { decision: 'back' });
        return { title: 'Previous' };
      },
    }))], '1');
    try {
      if (!gated) await assert.rejects(hub.beginConnectionFlow(request), /response/);
      else {
        const step = await hub.beginConnectionFlow(request);
        assert.equal(step.formButtons, true);
        assert.equal(step.details?.text, 'Example');
        const result = await hub.submitConnectionFlow(request.id, step.revision, { decision: 'back' });
        assert.equal(result.title, 'Previous');
      }
    } finally { await hub.close(); }
  }
});

test('a source cannot dismiss an initial screen or an interactive page as a sign-in handoff', async () => {
  for (const invalid of [{ title: 'Initial', returnToSignIn: true }, { ...page, returnToSignIn: true }]) {
    const hub = createLibraryHub([provider(async () => ({ page: invalid, async submit() { throw Error('unexpected'); } }))], '1');
    try { await assert.rejects(hub.beginConnectionFlow(request), /response/); } finally { await hub.close(); }
  }
});

test('only bounded fieldless status pages with a separate reader can refresh automatically', async () => {
  const status = { title: 'Working', submitLabel: 'Refresh', pollIntervalMs: 1500 };
  for (const invalid of [{ ...status, schema: page.schema }, { ...status, externalUrl: 'https://sample.invalid' },
    { ...status, submitLabel: undefined }, ...[999, 2000.5, 60001, NaN].map(pollIntervalMs => ({ ...status, pollIntervalMs })),
    status]) {
    const source = provider(async () => ({ page: invalid, async submit() { throw Error('Must never submit'); },
      ...invalid !== status && { async poll() { throw Error('Unexpected refresh'); } } }));
    const hub = createLibraryHub([source], '1');
    try { await assert.rejects(hub.beginConnectionFlow(request), /response/); } finally { await hub.close(); }
  }
});

test('connection milestones are bounded and owned by the displayed revision', async () => {
  for (const progress of [
    { labels: ['One', 'Two'], current: 1 }, { labels: [], current: 0 }, { labels: ['One'], current: 1 },
    { labels: ['One'], current: 0.5 }, { labels: [' '], current: 0 }, { labels: Array(9).fill('X'), current: 0 },
  ]) {
    const source = provider(async () => ({ page: { ...page, progress }, async submit() { throw Error('Unexpected'); } }));
    const hub = createLibraryHub([source], '1');
    try {
      const presented = hub.beginConnectionFlow(request);
      if (progress.labels.length === 2) {
        const view = await presented;
        progress.labels[1] = 'Changed';
        assert.deepEqual(view.progress, { labels: ['One', 'Two'], current: 1 });
      } else await assert.rejects(presented, /response/);
    } finally { await hub.close(); }
  }
});

test('only completed connection steps can present a credential-free HTTPS destination', async () => {
  let disposed = 0;
  for (const externalUrl of ['https://Portal.Example.test:443/account#restore', 'http://example.test', '/local',
    'https://private:password@accounts.example.test/', 'https://example.test/\nroute', 'https://example.test/\\unsafe',
    'https://example.test/' + 'a'.repeat(4096), 'javascript:alert(1)']) {
    const source = provider(async () => ({
      page: { title: 'Review', externalUrl, note: 'hidden', address: 'https://different.invalid/' },
      async submit() { throw Error('Not reachable'); }, dispose() { disposed++; },
    }));
    const hub = createLibraryHub([source], '1');
    const presented = hub.beginConnectionFlow(request);
    if (externalUrl.includes('Portal')) {
      assert.deepEqual(await presented, { title: 'Review', address, externalUrl: 'https://portal.example.test/account#restore', revision: 1 });
      await assert.rejects(hub.submitConnectionFlow(request.id, 1, {}), /configuration-changed/);
    } else await assert.rejects(presented, /response/);
    await hub.close();
  }
  const prompt = provider(async () => ({
    page: { ...page, externalUrl: 'https://example.test/' }, async submit() { throw Error('Not reachable'); }, dispose() { disposed++; },
  }));
  const hub = createLibraryHub([prompt], '1');
  await assert.rejects(hub.beginConnectionFlow(request), /response/);
  await hub.close();
  assert.equal(disposed, 9);
});

test('pre-login forms require a declared capability and reject unsafe schemas and secret defaults', async () => {
  let disposed = 0;
  for (const field of [
    { id: 'private', label: 'Private', kind: 'secret', defaultValue: 'unexpected' },
    { id: 'file', label: 'Upload', kind: 'danger-action', attachment: 'image', confirmMessage: 'Upload?' },
    { id: 'site', label: 'Site', kind: 'sandbox-html-link' },
  ] as const) {
    const source = provider(async () => ({
      page: { title: 'Test', submitLabel: 'Go', schema: { version: 1, sections: [{ id: 'one', title: 'One', fields: [field] }] } },
      async submit() { throw Error('Not reachable'); }, dispose() { disposed++; },
    }));
    const hidden = createLibraryHub([{ ...source, manifest: { ...manifest, sourceCapabilities: [] } }], '1');
    await assert.rejects(hidden.beginConnectionFlow(request), /unsupported/);
    await hidden.close();
    const hub = createLibraryHub([source], '1');
    await assert.rejects(hub.beginConnectionFlow(request), /response/);
    await hub.close();
  }
  assert.equal(disposed, 3);
});
