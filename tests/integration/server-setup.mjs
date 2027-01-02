import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { migrationServer, privateWatchHistory } from './migration-server.mjs';
import { verifyJellyfinReturn } from './jellyfin-return.mjs';
import { assertArtwork } from './artwork.mjs';
import { verifyFirstStorage } from './first-storage.mjs';
import { makeSeriesFixture } from './series.mjs';
import { checkEmptySetup, metadataScreen, resumeMovie, setupScreen } from './setup-screens.mjs';
import { receiverFixture, transferImage, verifyTransferRecovery } from './ssh-receiver.mjs';
import { catalogMember, checkCatalogs, durableSchemas, handoffCategory, observedSpace, receiverCategory, watchHandoff } from './handoff-space.mjs';
import { librarySettings } from '../browser/library-controls.mjs';
import { defaultValuesForSchema, localizeConnectionGuide, pluginInputValues, validatePluginManifest,
  validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { migrationRoute } from '../../packages/plugins/source-mediamanager/migration-route.mjs';
import { migrationFlow } from '../../packages/plugins/source-mediamanager/migration-flow.mjs';

const manifest = JSON.parse(await readFile('packages/plugins/source-mediamanager/manifest.json', 'utf8'));
const guide = manifest.connectionGuide;

test('handoff evidence distinguishes the original, returned, temporary and unaccounted catalogs on each volume', () => {
  const paths = new Map([['/private/one/library.db', 'original'], ['/private/two/library.db', 'returned']]);
  assert.deepEqual(catalogMember(paths, '/private/one/library.db'), { role: 'original', part: 'main' });
  for (const suffix of ['wal', 'shm', 'journal'])
    assert.deepEqual(catalogMember(paths, '/private/two/library.db-' + suffix), { role: 'returned', part: suffix });
  assert.equal(catalogMember(paths, '/private/three/library.db'), undefined);
  const volumes = {
    volume1: { logical: { installationCatalogs: 120 }, catalogs: { original: { main: { logicalBytes: 120 } } },
      availableBytes: 100, allocated: { installationCatalogs: 128 } },
    volume2: { logical: { installationCatalogs: 147 }, catalogs: { returned: { main: { logicalBytes: 140 }, wal: { logicalBytes: 7 } } },
      availableBytes: 160, allocated: { installationCatalogs: 192 } },
  };
  const roles = [...paths.values()];
  checkCatalogs(volumes, roles);
  const summary = observedSpace([{ volumes }, { volumes: { volume1: { availableBytes: 36,
    allocated: { installationCatalogs: 128, buildingCatalog: 64 } }, volume2: volumes.volume2 } }, { volumes }], 'volumes');
  assert.deepEqual(summary.volume1, { initialAllocated: 128, observedMaxAllocated: 192, finalAllocated: 128,
    observedMaxBuildingCatalog: 64, observedMinAvailable: 36 });
  assert.equal(summary.volume2.observedMaxBuildingCatalog, 0);
  assert.deepEqual(durableSchemas({ before: { kind: 'runtime' }, first: { kind: 'catalog' }, second: { kind: 'control' } }),
    ['first', 'second']);
  assert.doesNotMatch(JSON.stringify(summary), /private/);
  volumes.volume2.logical.buildingCatalog = 1;
  assert.throws(() => checkCatalogs(volumes, roles), /temporary catalog/);
  volumes.volume2.logical.buildingCatalog = 0;
  volumes.volume1.logical.installationCatalogs += 120;
  assert.throws(() => checkCatalogs(volumes, roles), /unexpected installation/);
  volumes.volume1.logical.installationCatalogs = 120;
  delete volumes.volume2.catalogs.returned.main;
  assert.throws(() => checkCatalogs(volumes, roles), /Missing main/);
});

test('storage evidence separates generated SDK modules from extra artwork and retained catalogs', () => {
  const sdk = '/setup/data/plugins/node/node_modules/@mediamanager/plugin-sdk/metadata/';
  assert.equal(handoffCategory(sdk + 'image-assets.js'), 'pluginModules');
  assert.equal(handoffCategory(sdk + 'image-assets.png'), 'extraArtwork');
  assert.equal(handoffCategory('/setup/data/metadata/image-assets.js'), 'extraArtwork');
  assert.equal(handoffCategory('/artwork/metadata/library/poster.png', true), 'activeArtwork');
  for (const dir of ['metadata', 'source-metadata', 'input-metadata', 'template-metadata', 'inactive-metadata'])
    assert.equal(handoffCategory('/.mm-exchange-cafe/' + dir + '/library/poster.png'), 'extraArtwork');
  assert.equal(handoffCategory('/.mm-exchange-cafe/postgres-input.db-journal'), 'buildingCatalog');
  assert.equal(handoffCategory('/new/.staging/data/data/jellyfin.db'), 'buildingCatalog');
  assert.equal(handoffCategory('/new/.mediamanager-exchange/origin/data/library.db'), 'retainedCatalog');
  assert.equal(handoffCategory('/new/.mediamanager-exchange/origin/data/users.db-wal'), 'retainedCatalog');
  assert.equal(receiverCategory('/returned.db'), 'deliveredCatalog');
  assert.equal(receiverCategory('/returned-server/.receiving/data/data/jellyfin.db'), 'buildingCatalog');
  assert.equal(receiverCategory('/returned-server/.incoming'), 'incomingFile');
  assert.equal(receiverCategory('/returned-server/.mediamanager-' + randomUUID() + '.db'), 'buildingCatalog');
  assert.equal(receiverCategory('/returned-server/instance/data/data/jellyfin.db'), 'deliveredCatalog');
  assert.equal(receiverCategory('/returned-server/instance/data/metadata/cover.png'), 'destinationArtwork');
  assert.equal(receiverCategory('/returned-server/backup/data/metadata/cover.png'), 'extraArtwork');
});

test('all four directions distinguish the two deployments, operator access and storage', () => {
  const keys = new Set();
  for (const direction of ['from-jellyfin', 'to-jellyfin', 'from-emby', 'to-emby']) {
    for (const source of ['host', 'docker']) for (const target of ['host', 'docker']) {
      for (const location of ['local', 'ssh', 'transfer', 'account']) for (const storage of ['disk', 'mount']) {
        const route = migrationRoute(direction, { source, target, location, storage });
        keys.add([direction, source, target, location, storage].join('/'));
        assert.equal(route.readVolume, source === 'docker');
        assert.equal(route.writeVolume, target === 'docker');
        assert.equal(route.account, location === 'account');
        assert.equal(route.remote, location === 'ssh' || location === 'transfer');
        assert.equal(route.canReuse, direction.endsWith('jellyfin') && location !== 'account' &&
          source === 'host' && target === 'host' && location !== 'transfer');
        if (storage === 'mount' || location === 'transfer' || source !== target) assert.ok(route.reviewPaths);
        assert.equal(route.canCompact, direction === 'from-jellyfin' && location !== 'account');
      }
    }
  }
  assert.equal(keys.size, 128);
});

function migrationBody(page) {
  const [identity, ...body] = page.blocks;
  assert.deepEqual(identity, { kind: 'identity', text: 'https://library.invalid' });
  assert.equal(page.blocks.map(block => (block.label ? block.label + '\n' : '') + block.text).join('\n\n'), page.description);
  return body;
}

test('deployment asks only for applicable settings and labels both ends of a transfer', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['from-jellyfin', 'to-jellyfin', 'from-emby', 'to-emby', 'create']) {
    let inventories = 0;
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async () => {
      assert.fail('an account-only review must not open the migration workspace');
    }, false, async observed => {
      assert.equal(observed, signal);
      inventories++;
      return { values: { accounts: 'User accounts · 2', folders: 'Media libraries · 1', overview: 'Review persistent storage',
        'volume.0': 'Program data\nFree 10 GiB', 'library.0': '/films', other: 'private' },
        schema: { sections: [{ fields: [{ id: 'library.0', label: 'Media library 1' },
          { id: 'volume.0', label: 'Storage 1' }, { id: 'other', label: 'other' }] }] } };
    });
    const { schema } = flow.page;
    assert.ok(validateUiSchema(schema).valid);
    const fields = schema.sections[0].fields;
    if (direction === 'create') {
      assert.deepEqual(fields.map(f => f.id), ['location', 'target']);
      continue;
    }
    const names = ['MediaManager', direction.endsWith('jellyfin') ? 'Jellyfin' : 'Emby'];
    if (direction.startsWith('from-')) names.reverse();
    assert.deepEqual(fields.slice(1, 3).map(f => f.label), ['Source · ' + names[0], 'Destination · ' + names[1]]);
    const values = pluginInputValues(schema, { ...defaultValuesForSchema(schema), location: 'account' });
    assert.deepEqual(values, { location: 'account' });
    const info = await flow.submit(values, signal);
    assert.equal(info.title, 'Migration inventory');
    if (direction.startsWith('from-')) {
      assert.equal(inventories, 0);
      assert.match(info.description, /Manage server.*Migration inventory/);
      assert.match(info.description, /stop the source/);
    } else {
      assert.equal(inventories, 1);
      assert.match(info.description, /User accounts · 2.*Media libraries · 1.*\/films/s);
      assert.match(info.description, /Review persistent storage.*Storage 1.*Free 10 GiB/s);
      assert.doesNotMatch(info.description, /private|other/);
    }
    assert.equal(info.submitLabel, 'Back to deployment');
    assert.deepEqual(await flow.submit({}, signal), flow.page);
    assert.equal((await flow.submit(values, signal)).title, info.title);
    await flow.dispose();
  }
});

test('one detected installation is preselected and competing installations require an explicit choice', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['from-jellyfin', 'from-emby']) for (const installations of [['/one'], ['/one', '/two']]) {
    let request;
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      if (body.action === 'status') return { state: 'idle', workspace: '/transfer', installations, suggestedName: 'MediaManager-new-3' };
      request = body;
      return { problem: 'exists' };
    });
    const { schema } = await flow.submit({ source: 'host', target: 'host', location: 'local', storage: 'disk' }, signal);
    assert.ok(validateUiSchema(schema).valid);
    const fields = { ...defaultValuesForSchema(schema), stopped: true };
    assert.equal(fields.name, 'MediaManager-new-3');
    if (installations.length === 1) assert.equal(fields.installation, installations[0]);
    else assert.throws(() => pluginInputValues(schema, fields), /Source/);
    const chosen = installations.at(-1);
    await flow.submit(pluginInputValues(schema, { ...fields, installation: chosen, source: 'discard' }), signal);
    assert.equal(request.installation, chosen);
    assert.equal(request.source, undefined);
    assert.throws(() => pluginInputValues(schema, { ...fields, installation: 'manual' }), /Path/);
    const retry = await flow.submit(pluginInputValues(schema, { ...fields, installation: 'manual', source: 'copy' }), signal);
    assert.equal(request.installation, undefined);
    assert.equal(request.source, 'copy');
    assert.equal(defaultValuesForSchema(retry.schema).installation, 'manual');
    assert.equal(defaultValuesForSchema(retry.schema).stopped, true);
  }
});

test('correcting one media path keeps other paths until a new plan is returned', async () => {
  const signal = new AbortController().signal;
  const id = randomUUID(), direction = 'from-jellyfin';
  const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
    if (body.action === 'status') return { state: 'idle', workspace: '/transfer' };
    if (body.action === 'review') return { id, plan: { direction, storage: { ready: false,
      folders: ['/a', '/b'].map(root => ({ root, identityRoot: root, status: 'missing' })) } } };
    assert.equal(body.action, 'folders');
    assert.deepEqual(body.paths, ['/mnt/first', 'second']);
    return { problem: 'source' };
  });
  await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'mount' }, signal);
  const page = await flow.submit({ name: 'new', stopped: true }, signal);
  const paths = { navigation: 'continue', folder0: '/mnt/first', folder1: 'second' };
  const retry = await flow.submit(pluginInputValues(page.schema, paths), signal);
  assert.deepEqual(defaultValuesForSchema(retry.schema), paths);
});

test('a multipart mapping retries an interrupted preview without carrying a cursor or activating the old plan', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['from-jellyfin', 'from-emby']) for (const firstRun of [false, true]) {
    const calls = [], id = randomUUID(), next = randomUUID(), serverId = randomUUID();
    const roots = Array.from({ length: 130 }, (_, i) => '/old/' + i + '/' + 'collection/'.repeat(49) + 'files');
    let cursor, attempts = 0;
    const plan = paths => ({ direction, output: '/local/New', source: '/local/Original', serverId,
      originalLogins: true, managerAccounts: [], embyAccounts: [], metadataMode: 'reuse', availableBytes: '1024',
      storage: { ready: true, folders: roots.map((identityRoot, index) => ({ identityRoot,
        root: paths[index], status: index === 110 ? 'empty' : 'readable', ready: true })) } });
    const proposed = [...roots];
    proposed[0] = '/corrected/first';
    proposed[129] = '/corrected/last';
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      calls.push(body);
      if (body.action === 'status') return { state: 'idle', workspace: '/local', canHandoff: true };
      if (body.action === 'review') return { id, plan: plan(roots) };
      if (body.action === 'execute') return { id: next, direction, state: 'running' };
      if (body.more) {
        attempts++;
        if (attempts === 1) throw Error('request');
        cursor = randomUUID();
        return { id, accepted: body.paths.length, cursor };
      }
      return { id: next, plan: plan(proposed) };
    }, firstRun);
    await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'mount' }, signal);
    let page = await flow.submit({ name: 'New', stopped: true }, signal);
    async function proceed(values = {}) {
      assert.equal(validateUiSchema(page.schema).valid, true);
      const inputs = pluginInputValues(page.schema, { ...defaultValuesForSchema(page.schema), ...values });
      page = await flow.submit(inputs, signal);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      for (let index = 0; index < 6; index++) {
        const fields = page.schema.sections[0].fields.slice(1);
        assert.ok(fields.every(field => field.kind === 'text' && field.description.includes(roots[Number(field.id.slice(6))])));
        if (attempt) assert.ok(fields.every(field => field.defaultValue === proposed[Number(field.id.slice(6))]));
        await proceed(index === 0 ? { folder0: proposed[0] } : index === 5 ? { folder129: proposed[129] } : {});
      }
      if (!attempt) assert.match(page.description, /did not confirm the folders/);
    }
    const parts = calls.filter(body => body.action === 'folders');
    assert.equal(parts.length, 3);
    assert.deepEqual(parts[0], parts[1]);
    assert.ok(parts.every(body => body.id === id && JSON.stringify(body).length < 65536));
    assert.equal(parts[2].cursor, cursor);
    assert.deepEqual([...parts[1].paths, ...parts[2].paths], proposed);
    const rows = [];
    for (let i = 0; page.title === 'Media folders'; i++) {
      assert.ok(i < roots.length && page.description.length <= 8192);
      assert.deepEqual(defaultValuesForSchema(page.schema), { navigation: 'continue' });
      rows.push(...page.blocks.filter(block => ['path', 'warning'].includes(block.kind)));
      await proceed();
    }
    assert.equal(rows.length, roots.length);
    assert.ok(rows.every((row, i) => row.text.startsWith(roots[i]) && row.text.includes(proposed[i])));
    assert.equal(rows[110].kind, 'warning');
    assert.equal(page.title, 'Review migration');
    assert.match(page.description, /Media folders\s+130/);
    if (firstRun) assert.match(page.details.text, /\/local\/New/);
    await proceed({ navigation: 'back', exclusive: true, allowEmpty: true, confirm: true });
    assert.equal(page.title, 'Media folders');
    await proceed();
    assert.deepEqual(defaultValuesForSchema(page.schema), { navigation: 'continue', exclusive: false, allowEmpty: false, confirm: false });
    assert.deepEqual(calls.map(body => body.action), ['status', 'review', 'folders', 'folders', 'folders']);
    await proceed({ exclusive: true, allowEmpty: true, confirm: true });
    assert.deepEqual(calls.at(-1), { action: 'execute', id: next, confirm: true, maintenance: true, exclusive: true,
      allowEmpty: true, ...!firstRun && { users: {} } });
  }
});

test('backup folder review asks again when the empty volume changes and keeps the selected ZIP through paging', async () => {
  const direction = 'from-backup', signal = new AbortController().signal, calls = [];
  const mappings = Array.from({ length: 128 }, (_, i) => ({ identityRoot: '/archive/' + i,
    root: '/current/' + i, status: i === 1 ? 'empty' : 'readable', editable: i !== 82 }));
  const backup = { mappings, serverId: randomUUID(), bytes: 42, folders: mappings.length, date: '2026-12-01',
    options: { Database: true }, version: '13.0.0' };
  const changed = mappings.map((row, i) => ({ ...row, status: i === 117 ? 'empty' : 'readable' }));
  const flow = migrationFlow({ guideTopic: direction, locale: 'en-US', address: 'https://library.invalid' }, async body => {
    calls.push(body);
    if (body.action === 'status') return { state: 'idle' };
    if (body.action === 'review') return { id: 'initial', backup };
    if (body.action === 'folders') return { id: body.id === 'initial' ? 'changed' : 'updated', backup: { ...backup, mappings: changed } };
    return { state: 'idle' };
  }, true);
  let page = await flow.submit({}, signal);
  const visit = async values => {
    if (page.schema) assert.ok(validateUiSchema(page.schema).valid);
    page = await flow.submit(pluginInputValues(page.schema, { ...defaultValuesForSchema(page.schema), ...values }), signal);
  };
  for (let i = 0; i < 2; i++) {
    for (let j = 0; page.submitLabel === 'Next page'; j++) {
      assert.ok(j < 6 && page.description.includes('/current/82'));
      await visit({});
    }
    assert.equal(defaultValuesForSchema(page.schema).allowEmpty, false);
    await visit({ allowEmpty: true });
    assert.deepEqual(calls.at(-1).paths, mappings.filter(row => row.editable).map(row => row.root));
  }
  assert.equal(page.title, 'Media folders');
  assert.ok(page.blocks.some(block => block.kind === 'warning' && block.text.includes('/current/117')));
  assert.equal(page.submitLabel, 'Next page');
  await visit({});
  assert.ok(page.description.includes('/current/127'));
  await visit({});
  assert.equal(page.backChoice, 'previous');
  await visit({ decision: 'previous' });
  await visit({});
  await visit({ decision: 'cancel' });
  assert.deepEqual(calls.map(body => body.action), ['status', 'review', 'folders', 'folders', 'cancel']);
  assert.equal(calls.at(-1).id, 'updated');
});

test('migration back actions discard consent, recheck changed inputs and cancel the latest mapping', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['from-jellyfin', 'from-emby']) {
    const calls = [], serverId = randomUUID();
    let active;
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      calls.push(body);
      assert.ok(!Object.hasOwn(body, 'navigation'));
      if (body.action === 'status') return { state: 'idle', workspace: '/local', canHandoff: true, canMapMetadata: true };
      if (body.action !== 'review') assert.equal(body.id, active);
      if (body.action === 'cancel') return { state: 'idle' };
      if (body.action === 'execute') return { problem: 'changed' };
      const root = body.paths?.[0] ?? '/old/films';
      active = randomUUID();
      return { id: active, plan: { direction, output: '/local/New', source: '/local/Original', serverId,
        originalLogins: true, managerAccounts: [], embyAccounts: [], metadataMode: 'reuse', availableBytes: '1024',
        retainedPostgresBytes: '2097152', earlierPostgres: { count: 2, bytes: '5242880' },
        setupPostgres: { count: 3, bytes: '3145728' },
        storage: { ready: true, folders: [{ root, identityRoot: '/old/films', status: 'readable' }] } } };
    }, true);
    let step = flow.page;
    const visit = async values => {
      assert.ok(validateUiSchema(step.schema).valid);
      const input = pluginInputValues(step.schema, { ...defaultValuesForSchema(step.schema), ...values });
      if (values.navigation === 'back') {
        assert.equal(step.formButtons, true);
        assert.deepEqual(input, { navigation: 'back' });
      }
      step = await flow.submit(input, signal);
    };
    const deployment = { location: 'local', source: 'docker', target: 'host', storage: 'mount' };
    const back = { navigation: 'back', confirm: true, exclusive: true };
    await visit(deployment);
    await visit(back);
    assert.deepEqual(defaultValuesForSchema(step.schema), deployment);
    await visit(deployment);
    await visit({ source: 'Original', name: 'New', stopped: true, separateMetadata: true, metadataFolder: 'artwork' });
    await visit({ folder0: '/mnt/films' });
    assert.equal(step.title, 'Review migration');
    assert.match(step.description, /Earlier PostgreSQL catalogs \(2\) · 5.00 MiB/);
    assert.match(step.description, /PostgreSQL setup databases \(3\) · 3.00 MiB/);
    await visit(back);
    assert.equal(defaultValuesForSchema(step.schema).folder0, '/mnt/films');
    await visit({ folder0: '/mnt/updated' });
    assert.equal(defaultValuesForSchema(step.schema).exclusive, false);
    await visit({ confirm: true, exclusive: true });
    assert.equal(step.title, 'Folders');
    assert.match(step.description, /source or plan changed/);
    const draft = defaultValuesForSchema(step.schema);
    assert.equal(draft.stopped, false);
    assert.equal(draft.source, 'Original');
    assert.equal(draft.name, 'New');
    assert.equal(draft.metadataFolder, 'artwork');
    await visit({ stopped: true });
    await visit({ folder0: '/mnt/films' });
    assert.equal(defaultValuesForSchema(step.schema).confirm, false);
    await flow.dispose();
    assert.deepEqual(calls.map(call => call.action), ['status', 'status', 'review', 'folders', 'folders',
      'execute', 'review', 'folders', 'cancel']);
    assert.equal(calls.at(-1).id, active);
  }
});

test('only an intentionally empty import asks for mount confirmation, even with another mount missing', async () => {
  const signal = new AbortController().signal;
  for (const [status, offline] of [['empty', false], ['readable', false], ['empty', true], ['missing', true]]) {
    const id = randomUUID(), direction = 'from-jellyfin', sent = [];
    const folder = { identityRoot: '/movies', root: '/movies', status, ready: status !== 'missing' };
    const folders = offline ? [folder, { identityRoot: '/tv', root: '/tv', status: 'missing', ready: false }] : [folder];
    const plan = { direction, output: '/new', source: '/old', serverId: randomUUID(), availableBytes: '1024',
      managerAccounts: [], embyAccounts: [], storage: { folders, ready: !offline } };
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      if (body.action === 'status') return { state: 'idle', workspace: '/transfer' };
      if (body.action === 'review') return { id: 'initial', plan: { ...plan, storage: { folders, ready: false } } };
      if (body.action === 'folders') return { id, plan };
      sent.push(body);
      return { id, direction, state: 'running' };
    });
    await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'mount' }, signal);
    await flow.submit({ name: 'new', stopped: true }, signal);
    const review = await flow.submit({ folder0: '/movies', ...offline && { folder1: '/tv' } }, signal);
    const defaults = defaultValuesForSchema(review.schema);
    assert.equal(defaults.allowEmpty, status === 'empty' ? false : undefined);
    if (status === 'empty') {
      const unchanged = await flow.submit({ confirm: true }, signal);
      assert.equal(unchanged.title, 'Review migration');
      assert.deepEqual(sent, []);
    }
    await flow.submit({ confirm: true, allowEmpty: true }, signal);
    assert.equal(sent[0].allowEmpty, status === 'empty' ? true : undefined);
  }
});

test('a late disk failure during migration or recovery warns about the affected storage and never offers activation', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['from-jellyfin', 'from-emby', 'from-backup']) {
    for (const problem of ['storage-full', 'postgres-full']) {
      const calls = [], id = randomUUID();
      const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
        calls.push(body.action);
        return { id, direction, state: 'failed', problem, detail: '/private/error', activation: { serverId: randomUUID() } };
      }, true);
      const result = await flow.submit(direction === 'from-backup' ? {} :
        { location: 'local', source: 'host', target: 'host', storage: 'disk' }, signal);
      assert.equal(result.title, 'Review on the server');
      assert.equal(migrationBody(result)[0].kind, 'warning');
      assert.match(result.description, problem === 'storage-full' ? /quotas.*temporary drives.*partial files/ : /PostgreSQL.*log volumes.*existing databases/);
      assert.doesNotMatch(result.description, /private|Switch and sign in|Verification complete/);
      assert.equal(result.submitLabel, undefined);
      await flow.dispose();
      assert.deepEqual(calls, ['status', 'acknowledge']);
    }
  }
});

test('mounted media can use compact local import and review failures preserve the choices', async () => {
  const signal = new AbortController().signal;
  const issues = ['space', 'mounted-database', 'metadata', 'artwork'];
  const flow = migrationFlow({ guideTopic: 'from-jellyfin', address: 'https://library.invalid', locale: 'en-US' }, async body => {
    if (body.action === 'status') return { state: 'idle', workspace: '/local' };
    assert.equal(body.action, 'review');
    return { problem: issues.shift() };
  });
  let page = await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'mount' }, signal);
  const draft = { stopped: true, source: 'source', name: '库' };
  const fields = () => defaultValuesForSchema(page.schema);
  assert.equal(fields().compact, true);
  assert.equal(fields().reuse, false);
  page = await flow.submit({ ...draft, compact: false }, signal);
  assert.match(page.description, /not enough space/);
  assert.equal(fields().compact, false);
  assert.equal(fields().stopped, false);
  for (const reason of [/media can stay on rclone/, /old artwork folder/, /metadata folder and its permissions/]) {
    page = await flow.submit({ ...draft, compact: true, reuse: true }, signal);
    assert.match(page.description, reason);
    assert.equal(fields().name, draft.name);
    assert.equal(fields().compact, true);
    assert.equal(fields().reuse, true);
  }
});

test('both import wizards retain a separate metadata volume on retry and omit it when turned off', async () => {
  for (const guideTopic of ['from-jellyfin', 'from-emby']) {
    const calls = [];
    const flow = migrationFlow({ guideTopic, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      if (body.action === 'status') return { state: 'idle', workspace: '/local', canMapMetadata: true };
      calls.push(body);
      return { problem: 'artwork' };
    });
    const signal = new AbortController().signal;
    let page = await flow.submit({ location: 'local', source: 'docker', target: 'host', storage: 'disk' }, signal);
    const draft = { ...defaultValuesForSchema(page.schema), stopped: true, source: 'native', separateMetadata: true, metadataFolder: 'artwork' };
    page = await flow.submit(draft, signal);
    assert.equal(calls[0].metadataFolder, 'artwork');
    assert.ok(!Object.hasOwn(calls[0], 'separateMetadata'));
    assert.equal(defaultValuesForSchema(page.schema).metadataFolder, 'artwork');
    await flow.submit({ ...draft, separateMetadata: false }, signal);
    assert.ok(!Object.hasOwn(calls[1], 'metadataFolder'));
  }
});

test('migration accepts legacy storage reviews and rejects inconsistent volume or history records', async () => {
  const direction = 'from-jellyfin', signal = new AbortController().signal;
  const verified = { verified: 1, unavailable: 0 };
  const earlier = { kind: 'earlierEmby', bytes: '512' };
  for (const { volume = undefined, earlierCatalogs, earlierFiles, valid } of [
    { valid: true }, { volume: 0, valid: true },
    ...['0', null, -1, 0.5, 1].map(volume => ({ volume })),
    { volume: 0, earlierCatalogs: { verified: 0, unavailable: 2 }, valid: true },
    { volume: 0, earlierCatalogs: { verified: 0, unavailable: -1 } },
    { volume: 0, earlierCatalogs: verified }, { volume: 0, earlierFiles: [earlier] },
    { volume: 0, earlierCatalogs: verified, earlierFiles: [earlier, earlier] },
    { volume: 0, earlierCatalogs: verified, earlierFiles: [{ ...earlier, kind: 'catalog' }] },
    { volume: 0, earlierCatalogs: verified, earlierFiles: [{ ...earlier, allocatedBytes: '1.5' }] },
  ]) {
    const calls = [], id = randomUUID();
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      calls.push(body.action);
      if (body.action === 'status') return { state: 'idle', workspace: '/local', canHandoff: true };
      if (body.action === 'cancel') return { state: 'idle' };
      assert.equal(body.action, 'review');
      return { id, plan: { direction, output: '/new', source: '/old', serverId: randomUUID(),
        embyAccounts: [], managerAccounts: [], originalLogins: true, metadataMode: 'reuse',
        databaseMode: 'reserved-source', availableBytes: '4096', estimatedCopyBytes: '0', copySpaceWarning: false,
        preservation: {
          ...volume === undefined ? {} : { volumes: [{ availableBytes: '4096', files: [], earlierFiles }], earlierCatalogs },
          folders: [
            { role: 'source', path: '/old', location: 'host' },
            { role: 'destination', path: '/new', location: 'mounted', volume },
          ],
        } } };
    }, true);
    const folders = await flow.submit({ location: 'local', source: 'host', target: 'docker', storage: 'disk' }, signal);
    const result = flow.submit({ ...defaultValuesForSchema(folders.schema), stopped: true, source: 'old', name: 'new' }, signal);
    if (valid) {
      const { details, description } = await result;
      if (earlierCatalogs) assert.match(description, /Unverified catalogs excluded from these sizes · 2/);
      assert.match(details.text, /Program data · Host filesystem\n\/old/);
      assert.match(details.text, /New folder · Mounted storage\n\/new/);
      if (volume === undefined) assert.doesNotMatch(details.text, /Storage volume/);
      else assert.match(details.text, /Storage volume 1\nFree space · 4\.0 KiB\nEstimated database and metadata copies · 0 B\nNew folder/);
    } else await assert.rejects(result, { message: 'response' });
    await flow.dispose();
    assert.deepEqual(calls, ['status', 'review', 'cancel']);
  }
});

test('long installation paths stay with their volume and never turn a storage review into consent', async () => {
  const signal = new AbortController().signal;
  const prefix = '/archive'.repeat(380);
  const source = prefix + '/old', output = prefix + '/new', metadata = prefix + '/artwork';
  const program = prefix + '/program', catalog = source + '/data/jellyfin.db', config = source + '/config';
  const direction = 'from-jellyfin';
  for (const firstRun of [false, true]) {
    const calls = [], id = randomUUID(), serverId = randomUUID();
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      calls.push(body.action);
      if (body.action === 'status') return { state: 'idle', workspace: prefix, canHandoff: true };
      if (body.action === 'execute') {
        assert.equal(body.id, id);
        assert.equal(body.confirm, true);
        assert.equal(body.exclusive, true);
        return { id, direction, state: 'running' };
      }
      assert.equal(body.action, 'review');
      return { id, plan: { direction, output, source, serverId, embyAccounts: [], managerAccounts: [],
        originalLogins: firstRun, metadata, metadataMode: 'reuse', availableBytes: '65536',
        databaseMode: 'reserved-source', estimatedCopyBytes: '0', copySpaceWarning: false,
        preservation: { program, volumes: [{ availableBytes: '8192', files: [] }, { availableBytes: '65536', files: [] }],
          folders: [
            { role: 'source', path: source, location: 'host', volume: 0 },
            { role: 'configuration', path: config, location: 'program', volume: 0 },
            { role: 'catalog', path: catalog, location: 'host', volume: 0 },
            { role: 'metadata', path: metadata, location: 'mounted', volume: 1 },
            { role: 'destination', path: output, location: 'memory', volume: 1 },
          ] } } };
    }, firstRun);
    const folders = await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'disk' }, signal);
    let page = await flow.submit({ ...defaultValuesForSchema(folders.schema), stopped: true, source: 'old', name: 'new' }, signal);
    const submit = async (changes = {}) => {
      assert.ok(validateUiSchema(page.schema).valid);
      page = await flow.submit(pluginInputValues(page.schema, { ...defaultValuesForSchema(page.schema), ...changes }), signal);
    };
    const blocks = [];
    let last;
    for (let index = 0; page.title !== 'Review migration'; index++) {
      assert.equal(page.title, 'Storage on this server');
      assert.ok(index < 12 && page.description.length <= 8192 && page.blocks.length <= 128);
      assert.equal(defaultValuesForSchema(page.schema).confirm, undefined);
      blocks.push(...migrationBody(page));
      last = page.description;
      await submit({ confirm: true, exclusive: true });
    }
    for (const [file, volume] of [[source, 1], [config, 1], [catalog, 1], [metadata, 2], [output, 2]]) {
      assert.ok(blocks.some(block => block.label === 'Storage volume ' + volume && block.text.endsWith('\n' + file)));
    }
    assert.equal(blocks.some(block => block.text.includes(program)), !firstRun);
    assert.ok(page.description.includes(output) && page.description.includes(serverId));
    assert.match(page.description, /Verify persistent storage/);
    assert.match(page.description, /No extra copy of the original database or artwork/);
    assert.ok(page.description.length <= 8192 && (!firstRun || page.details.text.length <= 8192));
    await submit({ navigation: 'back', confirm: true, exclusive: true });
    assert.equal(page.description, last);
    await submit();
    assert.deepEqual(defaultValuesForSchema(page.schema), { navigation: 'continue', exclusive: false, confirm: false });
    assert.deepEqual(calls, ['status', 'review']);
    await submit({ confirm: true, exclusive: true });
    assert.deepEqual(calls, ['status', 'review', 'execute']);
    await flow.dispose();
  }
});

test('both local imports reuse one artwork volume and require explicit consent even when no full copy is needed', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['from-emby', 'from-jellyfin']) {
    const id = randomUUID(), sent = [];
    let recover = true;
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      if (body.action === 'status') return { state: 'idle', workspace: '/local', canHandoff: true };
      if (body.action === 'review') {
        assert.equal(body.reuse, true);
        if (direction === 'from-jellyfin') assert.equal(body.compact, true);
        if (recover) {
          recover = false;
          return { problem: direction === 'from-emby' ? 'emby-recovery' : 'recovery' };
        }
        return { id, plan: { direction, output: '/new', source: '/old', serverId: randomUUID(),
          embyAccounts: [], managerAccounts: [], originalLogins: true, metadataMode: 'reuse',
          databaseMode: direction === 'from-emby' ? 'retained-source' : 'reserved-source',
          metadata: '/old/metadata', metadataOutput: '/old/metadata', databaseBytes: String(40 * 2 ** 30),
          preservation: { program: '/private/server', earlierCatalogs: { verified: 2, unavailable: 1 }, volumes: [
            { availableBytes: '3072', files: [{ kind: 'catalog', bytes: String(40 * 2 ** 30) },
              { kind: 'journal', bytes: '4608', allocatedBytes: '8192' }],
              earlierFiles: [{ kind: 'earlierEmby', bytes: '4096', allocatedBytes: '4096' }] },
            { availableBytes: '4096', files: [{ kind: 'metadata', bytes: String(100 * 2 ** 30) }] },
            { availableBytes: String(60 * 2 ** 30), files: [] },
            { files: [], earlierFiles: [{ kind: 'earlierJellyfin', bytes: '8192' }, { kind: 'earlierJournal', bytes: '512' }] },
          ], folders: [
            { role: 'source', path: '/old', location: 'container', volume: 0 },
            { role: 'configuration', path: '/old/config', location: 'program', volume: 0 },
            { role: 'catalog', path: '/old/data', location: 'unknown', volume: 0 },
            { role: 'metadata', path: '/old/metadata', location: 'mounted', volume: 1 },
            { role: 'destination', path: '/new', location: 'memory', volume: 2 },
          ] },
          metadataBytes: String(100 * 2 ** 30), estimatedCopyBytes: '0', copySpaceWarning: false,
          availableBytes: String(60 * 2 ** 30) } };
      }
      if (body.action === 'acknowledge') return { state: 'idle' };
      sent.push(body);
      if (direction === 'from-jellyfin') return { id, direction, state: 'failed', problem: 'jellyfin-asset',
        receipt: { missingFile: '/media/Winter/Winter.idx' } };
      return { id, direction, state: 'failed', problem: 'handoff-review', receipt: { report: '/local/handoff-review.json' } };
    }, true);
    const folders = await flow.submit({ location: 'local', source: 'host', target: 'docker', storage: 'disk' }, signal);
    const draft = { ...defaultValuesForSchema(folders.schema), stopped: true, source: 'old', name: 'new' };
    const recovery = await flow.submit(draft, signal);
    assert.match(recovery.description, direction === 'from-emby' ? /Open Emby/ : /Let Jellyfin recover/);
    assert.equal(defaultValuesForSchema(recovery.schema).stopped, false);
    const review = await flow.submit(draft, signal);
    assert.match(review.description, /No extra copy of the original database or artwork/);
    assert.match(review.description, /Program data · Container filesystem/);
    assert.match(review.description, /Configuration · In the program folder/);
    assert.match(review.description, /SQLite · Unknown/);
    assert.match(review.description, /New folder · Temporary memory/);
    assert.match(review.description, /Verify persistent storage/);
    assert.match(review.description, /Unverified catalogs excluded from these sizes · 1/);
    assert.match(review.description, /Keep earlier databases until you verify/);
    assert.match(review.details.text, /Earlier SQLite catalogs \(2\)/);
    assert.match(review.details.text, /Emby · Earlier SQLite catalogs · File size 4\.0 KiB · Size on disk 4\.0 KiB/);
    assert.match(review.details.text, /Storage volume 4\nJellyfin · Earlier SQLite catalogs · File size 8\.0 KiB\nEarlier SQLite journals · File size 512 B/);
    assert.match(review.details.text, /Metadata · Mounted storage\n\/old\/metadata/);
    assert.match(review.details.text, /Storage volume 1\nFree space · 3\.0 KiB\nSQLite · File size 40\.00 GiB/);
    assert.match(review.details.text, /SQLite journals · File size 4\.5 KiB · Size on disk 8\.0 KiB/);
    assert.match(review.details.text, /Storage volume 2\nFree space · 4\.0 KiB\nMetadata · File size 100\.00 GiB/);
    assert.match(review.details.text, /Storage volume 3\nFree space · 60\.00 GiB\nEstimated database and metadata copies · 0 B/);
    assert.doesNotMatch(review.details.text, /private\/server/);
    assert.match(review.description, /PostgreSQL/);
    assert.doesNotMatch(review.description, /240\.00 GiB|working copy|may fill this drive/);
    assert.equal(defaultValuesForSchema(review.schema).exclusive, false);
    await flow.submit({ confirm: true }, signal);
    assert.deepEqual(sent, []);
    const blocked = await flow.submit({ confirm: true, exclusive: true }, signal);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].exclusive, true);
    assert.match(blocked.description, /No switch was made/);
    if (direction === 'from-jellyfin') {
      assert.match(blocked.description, /both \.idx and \.sub/);
      assert.ok(blocked.description.includes('/media/Winter/Winter.idx'));
    } else assert.ok(blocked.description.includes('/local/handoff-review.json'));
    await flow.dispose();
  }
});

test('repairing handoff files reopens the same choices with a fresh review and no previous consent', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['from-jellyfin', 'from-emby']) for (const changed of [false, true]) {
    const calls = [], original = randomUUID(), replacement = randomUUID();
    let active, failed, retired = false, interrupted = false;
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      calls.push(body.action);
      if (body.action === 'status') {
        if (retired && !interrupted) {
          interrupted = true;
          throw Error('request');
        }
        return { state: 'idle', workspace: '/local', canHandoff: true, canMapMetadata: true };
      }
      if (body.action !== 'review') assert.equal(body.id, active);
      if (body.action === 'acknowledge' || body.action === 'cancel') {
        assert.equal(body.action === 'acknowledge', active === failed);
        if (body.action === 'acknowledge' && changed) {
          if (retired) return { problem: 'changed' };
          retired = true;
          throw new SyntaxError('Truncated acknowledgement');
        }
        retired = true;
        return { state: 'idle' };
      }
      if (body.action === 'execute') {
        failed = active;
        return { id: active, direction, state: 'failed', ...(direction === 'from-emby'
          ? { problem: 'handoff-review', receipt: { report: '/local/check.json' } }
          : { problem: 'jellyfin-asset', receipt: { missingFile: 'E:/Media/Winter.sub' } }) };
      }
      assert.ok(['review', 'folders'].includes(body.action));
      active = randomUUID();
      return { id: active, plan: { direction, output: '/local/New', source: '/local/Original',
        serverId: changed && retired ? replacement : original, originalLogins: true, managerAccounts: [], embyAccounts: [],
        metadataMode: 'reuse', availableBytes: '1024', storage: { ready: true, folders: [
          { root: body.paths?.[0] ?? '/old/films', identityRoot: '/old/films', status: 'readable' },
        ] } } };
    }, true);
    const step = await flow.submit({ location: 'local', source: 'docker', target: 'host', storage: 'mount' }, signal);
    const settings = { ...defaultValuesForSchema(step.schema), name: 'New', source: 'Original',
      separateMetadata: true, metadataFolder: 'art/metadata', stopped: true };
    await flow.submit(settings, signal);
    await flow.submit({ folder0: '/mnt/films' }, signal);
    const error = await flow.submit({ confirm: true, exclusive: true }, signal);
    assert.equal(error.submitLabel, 'Review folders again');
    assert.equal(error.blocks.at(-1).kind, 'path');
    assert.equal(error.blocks.at(-1).text, direction === 'from-emby' ? '/local/check.json' : 'E:/Media/Winter.sub');
    for (let attempt = 0; attempt < (changed ? 2 : 1); attempt++) {
      const lost = await flow.submit({}, signal);
      assert.equal(lost.submitLabel, 'Review folders again');
      assert.match(lost.description, /connection was interrupted/);
      assert.equal(lost.blocks.at(-1).text, error.blocks.at(-1).text);
      assert.equal(lost.schema, undefined);
    }
    const next = await flow.submit({}, signal);
    assert.deepEqual(defaultValuesForSchema(next.schema), { ...settings, stopped: false });
    assert.equal((await flow.submit(defaultValuesForSchema(next.schema), signal)).title, 'Folders');
    const map = await flow.submit(settings, signal);
    assert.equal(defaultValuesForSchema(map.schema).folder0, changed ? '/old/films' : '/mnt/films');
    const review = await flow.submit(defaultValuesForSchema(map.schema), signal);
    assert.notEqual(active, failed);
    assert.equal(defaultValuesForSchema(review.schema).exclusive, false);
    assert.equal(defaultValuesForSchema(review.schema).confirm, false);
    await flow.dispose();
    assert.deepEqual(calls, ['status', 'review', 'folders', 'execute', 'acknowledge',
      ...changed ? ['acknowledge'] : [], 'status', 'status', 'review', 'folders', 'cancel']);
  }
});

test('an explicitly independent Emby copy explains its extra space and warns before consent', async () => {
  const signal = new AbortController().signal;
  for (const warning of [true, false]) {
    const direction = 'from-emby';
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      if (body.action === 'status') return { state: 'idle', workspace: '/local' };
      assert.equal(body.action, 'review');
      return { id: randomUUID(), plan: { direction, output: '/new', source: '/old', serverId: randomUUID(),
        embyAccounts: [], managerAccounts: [], originalLogins: true, databaseMode: 'exchange', metadataMode: 'convert',
        metadata: '/old/metadata', metadataOutput: '/new/data/metadata', databaseBytes: String(40 * 2 ** 30),
        metadataBytes: String(100 * 2 ** 30), estimatedCopyBytes: String(240 * 2 ** 30), copySpaceWarning: warning,
        availableBytes: String((warning ? 160 : 400) * 2 ** 30) } };
    }, true);
    await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'disk' }, signal);
    const page = await flow.submit({ stopped: true, name: 'new' }, signal);
    assert.match(page.description, /Estimated database and metadata copies · 240\.00 GiB/);
    assert.match(page.description, /kept for return, plus a working copy/);
    assert.match(page.description, /extra space for PostgreSQL, temporary files/);
    assert.equal(migrationBody(page)[0].text.startsWith('The copies may fill this drive.'), warning);
    assert.equal(defaultValuesForSchema(page.schema).confirm, false);
  }
});

test('only a first Emby export needs an installation and the workspace selection never replaces the source', async () => {
  const signal = new AbortController().signal;
  for (const [settings, choice, expected] of [
    [{}, {}, {}],
    [{ template: true, templatePath: '/approved' }, {}, { stopped: true }],
    [{ template: true, installations: ['/detected'] }, {}, { installation: '/detected', stopped: true }],
    [{ template: true }, { templateFolder: 'native' }, { templateFolder: 'native', stopped: true }],
    [{ template: true, installations: ['/one', '/two'] }, { installation: 'manual', templateFolder: 'native' },
      { templateFolder: 'native', stopped: true }],
  ]) {
    const sent = [];
    const flow = migrationFlow({ guideTopic: 'to-emby', address: 'https://library.invalid', locale: 'en-US' }, async body => {
      if (body.action === 'status') return { state: 'idle', workspace: '/work', ...settings };
      sent.push(body);
      return { problem: 'name' };
    });
    const page = await flow.submit({ location: 'local' }, signal);
    assert.ok(validateUiSchema(page.schema).valid);
    const ids = page.schema.sections[0].fields.map(f => f.id);
    assert.equal(ids.includes('stopped'), !!settings.template);
    assert.equal(ids.includes('templateFolder'), !!settings.template && !settings.templatePath);
    assert.equal(ids.includes('source'), false);
    if (settings.templatePath) assert.ok(page.description.includes(settings.templatePath));
    if (settings.template) assert.match(page.description, /matching users in Emby/);
    const values = pluginInputValues(page.schema, { ...defaultValuesForSchema(page.schema), ...choice, name: 'Result', ...settings.template && { stopped: true } });
    const retry = await flow.submit(values, signal);
    assert.deepEqual(sent, [{ action: 'review', direction: 'to-emby', name: 'Result', ...expected }]);
    if (choice.templateFolder) assert.equal(defaultValuesForSchema(retry.schema).templateFolder, choice.templateFolder);
    await flow.dispose();
  }
});

async function embyReview(direction, embyAccounts, managerAccounts = [], currentOwner, firstRun = false, restoredServerId) {
  const signal = new AbortController().signal;
  const sent = [];
  const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
    if (body.action === 'status') return { state: 'idle', workspace: '/local', template: true };
    if (body.action === 'execute') {
      sent.push(body);
      return { id: body.id, direction, state: 'running' };
    }
    assert.equal(body.action, 'review');
    return { id: randomUUID(), plan: { direction, output: '/new', source: '/old', serverId: randomUUID(),
      availableBytes: '1024', managerAccounts, embyAccounts, currentOwner, restoredServerId, originalLogins: firstRun } };
  }, firstRun);
  await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'disk' }, signal);
  const page = await flow.submit({ stopped: true, name: 'new' }, signal);
  assert.ok(validateUiSchema(page.schema).valid);
  return { flow, sent, page, schema: page.schema, values: defaultValuesForSchema(page.schema) };
}

test('Emby account choices use confirmed roles and identities, never the first account or a name alone', async () => {
  const child = { name: 'Child', id: randomUUID() }, owner = { name: 'Owner', id: randomUUID(), administrator: true };
  const other = { name: 'Other', id: randomUUID(), administrator: true };
  const signal = new AbortController().signal;
  const form = embyReview;
  const single = await form('from-emby', [child, owner], [], child.id);
  assert.equal(single.values.owner, undefined);
  assert.match(single.page.description, /Administrator · Owner/);
  assert.equal(single.values.ownerLogin, undefined);
  await single.flow.submit({ confirm: true, owner: child.id, password: 'assigned', repeat: 'assigned' }, signal);
  assert.equal(single.sent[0].owner, owner.id);
  const previous = randomUUID();
  const restored = await form('from-emby', [], [], undefined, true, previous);
  assert.deepEqual(restored.values, { navigation: 'continue', confirm: false });
  assert.ok(restored.page.description.includes(previous));
  assert.match(restored.page.description, /previous MediaManager password/);
  await restored.flow.submit({ confirm: true, owner: 'stale', password: 'stale', repeat: 'stale' }, signal);
  assert.equal(restored.sent.length, 1);
  for (const key of ['owner', 'password', 'repeat', 'useEmbyLogin', 'keepOwner'])
    assert.ok(!Object.hasOwn(restored.sent[0], key));
  const eligible = { ...owner, canKeepPassword: true };
  const first = await form('from-emby', [], [], undefined, true);
  assert.match(first.page.description, /original Emby account/);
  assert.deepEqual(first.values, { navigation: 'continue', confirm: false });
  await first.flow.submit({ confirm: true, ownerLogin: 'current', password: 'discard', repeat: 'discard' }, signal);
  assert.deepEqual(Object.keys(first.sent[0]).sort(), ['action', 'confirm', 'exclusive', 'id', 'maintenance']);
  await assert.rejects(form('from-emby', [eligible], [], undefined, true), /response/);
  for (const keep of [false, true]) {
    const choice = await form('from-emby', [{ ...child, canKeepPassword: true }, eligible], [], owner.id);
    assert.equal(choice.values.ownerLogin, owner.id);
    const modes = choice.schema.sections[0].fields.find(field => field.id === 'ownerLogin').options;
    assert.deepEqual(modes.map(mode => mode.value), ['current', owner.id, 'new']);
    assert.throws(() => pluginInputValues(choice.schema, { ...choice.values, ownerLogin: 'new' }), /password/i);
    const progress = await choice.flow.submit(pluginInputValues(choice.schema, { ...choice.values, ...keep && { ownerLogin: 'current' }, password: 'discard', repeat: 'discard',
      confirm: true }), signal);
    assert.equal(progress.title, 'Migration in progress');
    const [request] = choice.sent;
    assert.equal(request.owner, owner.id);
    assert.equal(request.keepOwner, keep ? true : undefined);
    assert.equal(request.useEmbyLogin, keep ? undefined : true);
    assert.ok(!('password' in request) && !('repeat' in request));
  }
  const multiple = await form('from-emby', [eligible, { ...other, canKeepPassword: true }]);
  assert.match(multiple.page.description, /keep their roles[\s\S]*• Owner\n• Other/);
  assert.throws(() => pluginInputValues(multiple.schema, multiple.values), /Administrator login/);
  const many = await form('from-emby', [child, owner, other]);
  assert.doesNotMatch(JSON.stringify(many.schema), /Child/);
  assert.throws(() => pluginInputValues(many.schema, { ...many.values, password: 'a', repeat: 'a' }), /Administrator/);
  const retry = await many.flow.submit({ owner: other.id, password: 'secret-one', repeat: 'secret-two', confirm: true }, signal);
  assert.equal(defaultValuesForSchema(retry.schema).owner, other.id);
  assert.doesNotMatch(JSON.stringify(retry), /secret-/);
  const outbound = await form('to-emby', [child, owner, other], [owner, { name: other.name, id: randomUUID() }]);
  assert.match(outbound.page.description, /keep their Emby passwords and access rules/);
  assert.equal(outbound.values.user0, owner.id);
  assert.throws(() => pluginInputValues(outbound.schema, outbound.values), /Other/);
  const choices = outbound.schema.sections[0].fields.find(field => field.id === 'user1').options;
  assert.equal(choices.find(option => !option.disabled).value, other.id);
  const duplicate = await outbound.flow.submit({ ...outbound.values, confirm: true, user1: owner.id }, signal);
  assert.match(duplicate.description, /different Emby account/);
  assert.equal(defaultValuesForSchema(duplicate.schema).user1, owner.id);

  const targets = Array.from({ length: 13 }, (_, i) => ({ id: randomUUID(), name: 'Viewer ' + i }));
  const sources = targets.map((account, i) => i % 12 ? account : { ...account, id: randomUUID() });
  const paged = await form('to-emby', targets, sources);
  assert.equal(paged.page.title, 'Account settings');
  assert.throws(() => pluginInputValues(paged.schema, paged.values), /Viewer 0/);
  const last = await paged.flow.submit(pluginInputValues(paged.schema, { ...paged.values, user0: targets[0].id }), signal);
  assert.ok(validateUiSchema(last.schema).valid);
  const unmatched = defaultValuesForSchema(last.schema);
  assert.throws(() => pluginInputValues(last.schema, unmatched), /Viewer 12/);
  const final = await paged.flow.submit(pluginInputValues(last.schema, { ...unmatched, user12: targets[12].id }), signal);
  assert.equal(final.title, 'Review migration');
  assert.deepEqual(paged.sent, []);
  await paged.flow.submit(pluginInputValues(final.schema, { ...defaultValuesForSchema(final.schema), confirm: true }), signal);
  assert.deepEqual(paged.sent[0].users, Object.fromEntries(sources.map((source, i) => [source.id, targets[i].id])));
});

test('a large Emby import selects a specific administrator before offering that person’s login methods', async () => {
  const signal = new AbortController().signal;
  const child = { id: randomUUID(), name: 'Private child', administrator: false, canKeepPassword: true };
  const admins = Array.from({ length: 1100 }, (_, i) => ({ id: randomUUID(), name: 'Administrator ' + i,
    administrator: true, canKeepPassword: i > 0 }));
  const current = admins.at(-1);
  await assert.rejects(embyReview('from-emby', [...admins, { ...current }]), /response/);
  for (const login of ['current', current.id]) {
    const { flow, sent, page } = await embyReview('from-emby', [child, ...admins], [], current.id);
    let step = page;
    async function submit(changes) {
      assert.ok(validateUiSchema(step.schema).valid);
      assert.ok(JSON.stringify(step.schema).length <= 512 * 1024);
      step = await flow.submit(pluginInputValues(step.schema, { ...defaultValuesForSchema(step.schema), ...changes }), signal);
    }
    assert.equal(step.title, 'Choose an Emby account');
    assert.equal(defaultValuesForSchema(step.schema).target, 'search');
    assert.match(step.description, /1–32 \/ 1100/);
    assert.doesNotMatch(JSON.stringify(step), /Private child/);
    await assert.rejects(flow.submit({ target: current.id }, signal), /invalid-setting/);
    await submit({ target: 'next' });
    assert.match(step.description, /33–64/);
    await submit({ target: 'previous' });
    await submit({ filter: child.name });
    assert.match(step.description, /No matching accounts/);
    const filter = current.id.toUpperCase();
    await submit({ filter });
    await submit({ target: current.id });
    assert.equal(step.title, 'Review migration');
    assert.ok(step.description.includes(current.name) && step.description.includes(current.id));
    assert.throws(() => pluginInputValues(step.schema, defaultValuesForSchema(step.schema)), /Administrator login/);
    const methods = step.schema.sections[0].fields.find(field => field.id === 'ownerLogin');
    assert.deepEqual(methods.options.filter(o => !o.disabled).map(o => o.value), ['current', current.id, 'new']);
    await submit({ navigation: 'back', ownerLogin: 'new', password: 'discard', repeat: 'discard', confirm: true });
    assert.equal(defaultValuesForSchema(step.schema).filter, filter);
    assert.doesNotMatch(JSON.stringify(step), /discard/);
    await submit({ target: current.id });
    assert.equal(defaultValuesForSchema(step.schema).confirm, false);
    assert.deepEqual(sent, []);
    await submit({ ownerLogin: login, password: 'discard', repeat: 'discard', confirm: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].owner, current.id);
    assert.equal(sent[0].keepOwner, login === 'current' ? true : undefined);
    assert.equal(sent[0].useEmbyLogin, login === current.id ? true : undefined);
    assert.ok(!('password' in sent[0]) && !('repeat' in sent[0]));
    await flow.dispose();
  }
  const wide = admins.slice(0, 40).map(a => ({ ...a, name: a.name + 'x'.repeat(80) }));
  const { flow, sent, page } = await embyReview('from-emby', wide, [], wide[1].id);
  assert.equal(page.title, 'Choose an Emby account');
  const picked = await flow.submit({ target: wide[0].id }, signal);
  assert.ok(validateUiSchema(picked.schema).valid);
  assert.ok(!picked.schema.sections[0].fields.some(f => f.id === 'ownerLogin' || f.id === 'owner'));
  const retry = await flow.submit({ password: 'secret-one', repeat: 'secret-two', confirm: true }, signal);
  assert.ok(retry.description.includes(wide[0].id));
  assert.doesNotMatch(JSON.stringify(retry), /secret-/);
  assert.equal(defaultValuesForSchema(retry.schema).confirm, false);
  assert.deepEqual(sent, []);
  await flow.submit(pluginInputValues(retry.schema, { ...defaultValuesForSchema(retry.schema),
    password: 'assigned', repeat: 'assigned', confirm: true }), signal);
  assert.equal(sent[0].owner, wide[0].id);
  assert.equal(sent[0].password, 'assigned');
  await flow.dispose();
});

test('a large Emby account review searches, repairs duplicates across pages and retries an interrupted upload', async () => {
  const signal = new AbortController().signal;
  const id = randomUUID(), direction = 'to-emby';
  const accounts = Array.from({ length: 1100 }, (_, i) => ({ id: randomUUID(), name: 'Viewer ' + i }));
  const users = accounts.map(account => ({ ...account }));
  users[0].id = randomUUID();
  const batches = [], executed = [];
  let cursor, accepted = 0;
  const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
    assert.ok(JSON.stringify(body).length <= 65536);
    if (body.action === 'status') return { state: 'idle', workspace: '/local', template: true };
    if (body.action === 'review') return { id, plan: { direction, output: '/new', source: '/old', serverId: randomUUID(),
      availableBytes: '1024', managerAccounts: users, embyAccounts: accounts } };
    assert.equal(body.id, id);
    if (body.action === 'accounts') {
      assert.equal(body.confirm, undefined);
      if (!body.cursor) accepted = 0;
      else assert.equal(body.cursor, cursor);
      batches.push(body.pairs.length);
      for (const [source, target] of body.pairs) {
        assert.equal(source, users[accepted].id);
        assert.equal(target, accounts[accepted++].id);
      }
      cursor = randomUUID();
      if (batches.length === 2) throw Error('disconnected');
      return { id, cursor, accepted };
    }
    assert.equal(body.action, 'execute');
    assert.equal(body.accountCursor, cursor);
    assert.equal(body.users, undefined);
    assert.equal(body.confirm, true);
    assert.equal(accepted, users.length);
    executed.push(body);
    return { id, direction, state: 'running' };
  });
  await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'disk' }, signal);
  let step = await flow.submit({ stopped: true, name: 'new' }, signal);
  async function submit(changes = {}) {
    assert.ok(validateUiSchema(step.schema).valid);
    assert.ok(JSON.stringify(step.schema).length <= 512 * 1024);
    const values = defaultValuesForSchema(step.schema);
    if (step.title !== 'Review migration') assert.equal(values.confirm, undefined);
    step = await flow.submit(pluginInputValues(step.schema, { ...values, ...changes }), signal);
  }
  assert.equal(step.title, 'Account settings');
  assert.match(step.description, /Existing Emby accounts keep their Emby passwords and access rules/);
  assert.equal(defaultValuesForSchema(step.schema).user0, 'search');
  assert.equal(defaultValuesForSchema(step.schema).user1, accounts[1].id);
  await submit();
  assert.equal(step.title, 'Choose an Emby account');
  await submit({ target: 'next' });
  assert.match(step.description, /33–64/);
  await submit({ target: 'previous' });
  await submit({ filter: 'missing' });
  assert.match(step.description, /No matching accounts/);
  await submit({ filter: accounts[0].id.toUpperCase() });
  await submit({ target: accounts[0].id });
  assert.equal(defaultValuesForSchema(step.schema).user0, accounts[0].id);
  await submit();
  await submit({ user12: 'search' });
  await submit({ target: accounts[0].id });
  await submit();
  assert.match(step.description, /different Emby account/);
  assert.ok(step.description.includes(users[0].id) && step.description.includes(users[12].id));
  await submit({ navigation: 'back' });
  assert.equal(defaultValuesForSchema(step.schema).user0, accounts[0].id);
  await submit();
  assert.equal(defaultValuesForSchema(step.schema).user12, accounts[0].id);
  await submit({ user12: accounts[12].id });
  for (let page = 2; page < Math.ceil(users.length / 12); page++) {
    assert.equal(step.title, 'Account settings');
    await submit();
  }
  assert.equal(step.title, 'Review migration');
  assert.equal(defaultValuesForSchema(step.schema).confirm, false);
  await submit({ navigation: 'back' });
  assert.equal(step.title, 'Account settings');
  await submit();
  assert.deepEqual(batches, []);
  await submit({ confirm: true });
  assert.match(step.description, /did not confirm the accounts/);
  assert.equal(defaultValuesForSchema(step.schema).confirm, false);
  assert.equal(executed.length, 0);
  await submit({ confirm: true });
  assert.deepEqual(batches, [512, 512, 512, 512, 76]);
  assert.equal(executed.length, 1);
  assert.equal(step.title, 'Migration in progress');
});

test('mount repair pinpoints only affected folders and never displays an unapproved path', async () => {
  const signal = new AbortController().signal;
  const id = randomUUID(), direction = 'from-jellyfin';
  const checks = [
    { problem: 'mounts', mediaIssues: [{ index: 2, status: 'changed', root: '/unreviewed' }] },
    { problem: 'mounts' },
    { problem: 'mounts', mediaIssues: [{ index: 0, status: 'denied' }] },
  ];
  const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
    if (body.action === 'status') return { id, direction, state: 'done',
      receipt: { ready: false, output: '/instance', mediaReview: ['/films', '/series', '/archive'],
        mediaIssues: [{ index: 1, status: 'missing' }] } };
    assert.deepEqual(body, { action: 'recheck', id, confirm: true });
    return checks.shift();
  });
  const initial = await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'mount' }, signal);
  assert.match(initial.description, /\/series\nMissing/);
  assert.doesNotMatch(initial.description, /\/films|\/archive/);
  const changed = await flow.submit({}, signal);
  assert.match(changed.description, /The database is imported\. Restore the mounts/);
  assert.match(changed.description, /\/archive\nFolder changed/);
  assert.doesNotMatch(changed.description, /\/films|\/series|\/unreviewed|still empty or unavailable/);
  assert.equal((await flow.submit({}, signal)).description, changed.description);
  const inaccessible = await flow.submit({}, signal);
  assert.match(inaccessible.description, /still empty or unavailable/);
  assert.match(inaccessible.description, /\/films\n/);
  assert.doesNotMatch(inaccessible.description, /Folder changed|\/archive|\/series/);
});

test('a committed import keeps every approved mount and the recheck action across long localized receipts', async () => {
  const signal = new AbortController().signal;
  const locales = ['en-GB', 'zh-CN', 'zh-TW', 'zh-HK', 'ja-JP', 'ko-KR', 'de-DE', 'fr-FR', 'es-ES', 'ar-EG', 'he-IL'];
  for (const locale of locales) for (const direction of ['from-jellyfin', 'from-emby']) {
    const id = randomUUID(), serverId = randomUUID(), sent = [];
    const paths = Array.from({ length: 112 }, (_, index) => '/volumes/' + index + '/' + 'collection-'.repeat(16));
    const issues = paths.map((_, index) => ({ index, status: index % 2 ? 'missing' : 'changed', root: '/unapproved' }));
    const receipt = { output: '/instance', schema: 'fresh', verified: true, serverId, ready: false,
      loginReviews: 0, conflicts: 0, issues: 0, issueCounts: {
        conflict: 0, missing: 0, external: 0, 'origin-only': 0, 'requires-action': 0, retained: 0, inferred: 0,
      } };
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale }, async body => {
      sent.push(body.action);
      if (body.action === 'status') return { id, direction, state: 'done', resumable: true,
        receipt: { ...receipt, mediaReview: paths, mediaIssues: issues } };
      assert.deepEqual(body, { action: 'recheck', id, confirm: true });
      if (sent.length === 2) return { problem: 'mounts', mediaIssues: [issues.at(-1)] };
      return { id, direction, state: 'done', receipt: { ...receipt, ready: true, storage: '/approved.storage.json' },
        activation: { serverId, serverName: 'Imported', httpPort: 8096, previous: '/previous' } };
    }, true);
    const first = await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'mount' }, signal);
    const turn = (page, action) => flow.submit(pluginInputValues(page.schema, { action }), signal);
    const second = await turn(first, 'next');
    assert.equal(second.backChoice, 'previous');
    assert.deepEqual(await turn(second, 'previous'), first);
    const seen = [];
    let page = first;
    for (let n = 0; ; n++) {
      assert.ok(n < paths.length);
      assert.ok(page.choiceButtons && validateUiSchema(page.schema).valid);
      assert.ok(page.description.length <= 8192 && page.blocks.length <= 128);
      assert.match(page.description, /setup-resume\.json/);
      assert.doesNotMatch(page.description, /unapproved|\bundefined\b/);
      const options = page.schema.sections[0].fields[0].options;
      assert.equal(options[page.choiceHints.findIndex(hint => hint.primary)].value, 'recheck');
      if (locale !== 'en-GB') assert.ok(options.every(option => !/^(?:Next page|Previous page|Recheck media folders)$/.test(option.label)));
      for (const block of page.blocks.filter(block => block.text.startsWith('• '))) {
        const [path, diagnosis] = block.text.slice(2).split('\n');
        assert.ok(diagnosis);
        assert.equal(block.kind, seen.length % 2 ? 'path' : 'warning');
        seen.push(path);
      }
      if (!options.some(option => option.value === 'next')) break;
      page = await turn(page, 'next');
    }
    assert.deepEqual(seen, paths);
    assert.deepEqual(sent, ['status']);
    const remaining = await turn(page, 'recheck');
    assert.equal(remaining.schema, undefined);
    assert.ok(remaining.description.includes(paths.at(-1)) && !remaining.description.includes(paths[0]));
    const ready = await flow.submit({}, signal);
    assert.equal(defaultValuesForSchema(ready.schema).decision, 'stay');
    assert.deepEqual(sent, ['status', 'recheck', 'recheck']);
  }
});

test('a lost recheck response cannot substitute or reorder the original approved roots', async () => {
  const id = randomUUID(), direction = 'from-jellyfin', signal = new AbortController().signal;
  for (const replacement of [['/films', '/other'], ['/series', '/films'], ['/films'], ['/films', '/series']]) {
    const sent = [];
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      sent.push(body.action);
      if (body.action === 'recheck') throw Error('request');
      return { id, direction, state: 'done', resumable: true, receipt: { output: '/instance', schema: 'new', ready: false,
        mediaReview: sent.length === 1 ? ['/films', '/series'] : replacement,
        mediaIssues: [{ index: sent.length === 1 ? 0 : 1, status: 'changed' }] } };
    });
    await flow.submit({ location: 'local' }, signal);
    if (replacement[1] === '/series') {
      const next = await flow.submit({}, signal);
      assert.match(next.description, /\/series\nFolder changed/);
      assert.doesNotMatch(next.description, /\/films/);
      assert.equal(next.submitLabel, 'Recheck media folders');
    } else await assert.rejects(flow.submit({}, signal), /response/);
    assert.deepEqual(sent, ['status', 'recheck', 'status']);
  }
});

test('a mount write and a lost status response keep the same import until the server confirms the storage', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['from-jellyfin', 'from-emby']) for (const firstRun of [false, true]) {
    const id = randomUUID(), serverId = randomUUID(), sent = [];
    const original = { output: '/instance', schema: 'fresh', verified: true,
      ...direction === 'from-jellyfin' ? { serverId } : { restoredServerId: serverId },
      loginReviews: 0, conflicts: 0, issues: 0, issueCounts: {
        conflict: 0, missing: 0, external: 0, 'origin-only': 0, 'requires-action': 0, retained: 0, inferred: 0,
      } };
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      sent.push(body.action);
      if (sent.length === 1) return { id, direction, state: 'done', resumable: firstRun,
        receipt: { ...original, ready: false, mediaReview: ['/films', '/series'] } };
      if (sent.length <= 3) throw Error('request');
      if (sent.length === 4) return { problem: 'active' };
      return { id, direction, state: 'done', resumable: firstRun,
        receipt: { ...original, ready: true, storage: '/approved.storage.json' },
        activation: { serverId, serverName: 'Imported', httpPort: 8096, previous: '/previous' } };
    }, firstRun);
    await flow.submit({ location: 'local' }, signal);
    const pending = await flow.submit({}, signal);
    assert.match(pending.description, /media folders have not been confirmed/);
    assert.ok(pending.pollIntervalMs);
    const busy = await flow.poll(signal);
    assert.equal(busy.submitLabel, 'Check progress');
    const ready = await flow.submit({}, signal);
    assert.deepEqual(defaultValuesForSchema(ready.schema), firstRun ? { decision: 'stay' } : { switchServer: false });
    await flow.dispose();
    assert.deepEqual(sent, ['status', 'recheck', 'status', 'status', 'status']);
  }
});

test('mount status outages never retire an uncertain write or allow it to change destination', async () => {
  const signal = new AbortController().signal, direction = 'from-jellyfin', id = randomUUID();
  const original = { output: '/instance', schema: 'fresh', serverId: randomUUID(), verified: true };
  const ready = { ...original, ready: true, storage: '/approved.storage.json' };
  const missing = { ...original, ready: false, mediaReview: ['/films', '/series'] };
  for (const receipt of [null, { ...missing, mediaReview: ['/series', '/films'] }, { ...missing, mediaReview: ['/other', '/series'] },
    { ...ready, schema: 'other' }, { ...ready, output: '/other' }, { ...ready, serverId: randomUUID() },
    { ...ready, storage: undefined }, { ...ready, mediaReview: ['/unapproved'] }, missing]) {
    const sent = [];
    let online = false;
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      sent.push(body.action);
      if (sent.length > 1 && !online) throw Error('request');
      return { id, direction, state: 'done', receipt: sent.length === 1 ? missing : receipt };
    });
    await flow.submit({ location: 'local' }, signal);
    let page = await flow.submit({}, signal);
    for (let i = 0; i < 10; i++) {
      assert.ok(page.pollIntervalMs);
      page = await flow.poll(signal);
    }
    assert.equal(page.pollIntervalMs, undefined);
    assert.equal(page.submitLabel, 'Check progress');
    online = true;
    if (receipt === missing) {
      assert.equal((await flow.submit({}, signal)).submitLabel, 'Recheck media folders');
    } else if (receipt) await assert.rejects(flow.submit({}, signal), /response/);
    await flow.dispose();
    assert.deepEqual(sent, ['status', 'recheck', ...Array(receipt ? 12 : 11).fill('status'), ...receipt === missing ? ['acknowledge'] : []]);
  }
});

test('a late mount can be rechecked without a new import or an automatic switch', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['from-jellyfin', 'from-emby']) {
    const id = randomUUID(), serverId = randomUUID(), sent = [];
    const receipt = { output: '/new', schema: 'imported', verified: true, serverId,
      loginReviews: 0, conflicts: 0, issues: 0, issueCounts: {
        conflict: 0, missing: 0, external: 0, 'origin-only': 0, 'requires-action': 0, retained: 0, inferred: 0,
      } };
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      sent.push(body.action);
      if (body.action === 'status') return { id, direction, state: 'done',
        receipt: { ...receipt, ready: false, mediaReview: ['/mount/movies'] } };
      if (body.action === 'activate') {
        assert.equal(body.id, id);
        assert.equal(body.serverId, serverId);
        return sent.length === 4 ? { problem: 'mounts' } : { id, state: 'switching' };
      }
      assert.deepEqual(body, { action: 'recheck', id, confirm: true });
      if (sent.length === 2) return { problem: 'mounts' };
      return { id, direction, state: 'done', receipt: { ...receipt, ready: true, storage: '/new.storage.json' },
        activation: { serverId, serverName: 'Imported', httpPort: 8096, previous: '/previous' } };
    });
    const result = await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'mount' }, signal);
    assert.equal(result.submitLabel, 'Recheck media folders');
    assert.match(result.description, /\/mount\/movies/);
    assert.equal(result.schema, undefined);
    assert.equal(result.pollIntervalMs, undefined);
    const pending = await flow.submit({}, signal);
    assert.match(pending.description, /empty or unavailable/);
    assert.equal(pending.submitLabel, result.submitLabel);
    const ready = await flow.submit({}, signal);
    assert.equal(ready.title, 'Verification complete');
    assert.match(ready.description, /new\.storage\.json/);
    assert.equal(defaultValuesForSchema(ready.schema).switchServer, false);
    const disconnected = await flow.submit({ switchServer: true }, signal);
    assert.match(disconnected.description, /empty or unavailable/);
    assert.match(disconnected.description, /new\.storage\.json/);
    assert.equal(defaultValuesForSchema(disconnected.schema).switchServer, false);
    assert.equal((await flow.submit({ switchServer: true }, signal)).title, 'Switch requested');
    await flow.dispose();
    assert.deepEqual(sent, ['status', 'recheck', 'recheck', 'activate', 'activate']);
  }
});

test('a long imported server receipt preserves rollback paths and keeps remote activation separate', async () => {
  const signal = new AbortController().signal;
  const prefix = '/archive'.repeat(380);
  const previous = prefix + '/previous.json', output = prefix + '/new', storage = output + '.storage.json';
  for (const firstRun of [false, true]) for (const activate of [false, true]) {
    const direction = 'from-jellyfin', id = randomUUID(), serverId = randomUUID(), sent = [];
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      sent.push(body.action);
      if (body.action === 'status') return { id, direction, state: 'done',
        receipt: { output, schema: 'imported', serverId, verified: true, ready: true, storage },
        activation: { serverId, remote: true, serverName: 'Imported', httpPort: 8096, previous } };
      if (body.action === 'activate') {
        assert.deepEqual(body, { action: 'activate', id, serverId, confirm: true, remote: true });
        return { id, state: 'switching' };
      }
      assert.deepEqual(body, { action: 'acknowledge', id });
      return { state: 'idle' };
    }, firstRun);
    let page = await flow.submit({ location: 'local' }, signal);
    const submit = async (changes = {}) => {
      let values = changes;
      if (page.schema) {
        assert.ok(validateUiSchema(page.schema).valid);
        values = pluginInputValues(page.schema, { ...defaultValuesForSchema(page.schema), ...changes });
      }
      page = await flow.submit(values, signal);
    };
    const blocks = [];
    for (let n = 0; ; n++) {
      assert.ok(n < 8 && page.description.length <= 8192);
      assert.doesNotMatch(JSON.stringify(page), /switchServer|"decision"|manual inventory/);
      blocks.push(...migrationBody(page));
      if (page.submitLabel === 'Review') break;
      assert.equal(page.submitLabel, 'Next page');
      await submit();
    }
    for (const path of [previous, output, storage]) assert.ok(blocks.some(b => b.text.split('\n').includes(path)));
    const last = page.description;
    await submit();
    assert.match(page.description, /allows remote connections/);
    if (firstRun) {
      assert.ok(page.choiceButtons && page.details.text.includes(previous));
      assert.equal(page.backChoice, 'back');
    }
    await submit(firstRun ? { decision: 'back' } : { navigation: 'back', switchServer: true, remote: true });
    assert.equal(page.description, last);
    await submit();
    assert.deepEqual(defaultValuesForSchema(page.schema), firstRun ? { decision: 'stay' }
      : { navigation: 'continue', switchServer: false, remote: false });
    assert.deepEqual(sent, ['status']);
    await submit(activate ? firstRun ? { decision: 'switch' } : { switchServer: true, remote: true } : {});
    assert.deepEqual(sent, ['status', activate ? 'activate' : 'acknowledge']);
    if (activate) assert.ok(page.description.includes(previous));
    else assert.match(page.description, /current server is unchanged/);
    await flow.dispose();
  }
});

test('remote activation consent expires after a refused switch, including during setup', async () => {
  const signal = new AbortController().signal;
  for (const firstRun of [false, true]) {
    const direction = 'from-jellyfin', id = randomUUID(), serverId = randomUUID(), sent = [];
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      sent.push(body.action);
      if (body.action === 'status') return { id, direction, state: 'done',
        receipt: { output: '/new', schema: 'imported', serverId, verified: true, ready: true, storage: '/new.storage.json' },
        activation: { serverId, remote: true, serverName: 'Imported', httpPort: 8096, previous: '/previous' } };
      if (body.action === 'activate') {
        assert.deepEqual(body, { action: 'activate', id, serverId, confirm: true, remote: true });
        return { problem: 'changed' };
      }
      assert.deepEqual(body, { action: 'acknowledge', id });
      return { state: 'idle' };
    }, firstRun);
    const initial = await flow.submit({ location: 'local' }, signal);
    const safe = firstRun ? { decision: 'stay' } : { switchServer: false, remote: false };
    assert.deepEqual(defaultValuesForSchema(initial.schema), safe);
    if (!firstRun) {
      const approval = await flow.submit({ switchServer: true }, signal);
      assert.match(approval.description, /Approve remote access/);
      assert.deepEqual(defaultValuesForSchema(approval.schema), { switchServer: true, remote: false });
      assert.deepEqual(sent, ['status']);
    }
    const rejected = await flow.submit(firstRun ? { decision: 'switch' } : { switchServer: true, remote: true }, signal);
    assert.match(rejected.description, /source or plan changed/);
    const defaults = defaultValuesForSchema(rejected.schema);
    assert.deepEqual(defaults, safe);
    const kept = await flow.submit(defaults, signal);
    assert.match(kept.description, /current server is unchanged/);
    await flow.dispose();
    assert.deepEqual(sent, ['status', 'activate', 'acknowledge']);
  }
});

test('closing setup after restoring mounts releases the import owned by its temporary ticket', async () => {
  const signal = new AbortController().signal;
  const direction = 'from-jellyfin', id = randomUUID(), serverId = randomUUID(), sent = [];
  const receipt = { output: '/new', schema: 'imported', verified: true, serverId };
  const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
    sent.push(body.action);
    if (body.action === 'status') return { id, direction, state: 'done',
      receipt: { ...receipt, ready: false, mediaReview: ['/mount/movies'] } };
    if (body.action === 'recheck') return { id, direction, state: 'done',
      receipt: { ...receipt, ready: true, storage: '/new.storage.json' },
      activation: { serverId, serverName: 'Imported', httpPort: 8096, previous: '/previous' } };
    assert.deepEqual(body, { action: 'acknowledge', id });
    return { state: 'idle' };
  }, true);
  const review = await flow.submit({ location: 'local', storage: 'mount' }, signal);
  assert.equal(review.submitLabel, 'Recheck media folders');
  const result = await flow.submit({}, signal);
  assert.equal(defaultValuesForSchema(result.schema).decision, 'stay');
  await flow.dispose();
  assert.deepEqual(sent, ['status', 'recheck', 'acknowledge']);
});

test('a lost activation response verifies the address before sign-in and keeps the previous server on failure', async () => {
  const signal = new AbortController().signal;
  for (const recovery of ['rollback', 'port']) {
    const direction = 'from-jellyfin', id = randomUUID(), serverId = randomUUID(), sent = [];
    const receipt = { output: '/ready', schema: 'imported', serverId, verified: true, storage: '/ready.storage.json' };
    let attempts = 0;
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      sent.push(body.action);
      if (body.action === 'activate') throw Error('request');
      if (body.action === 'acknowledge') return { state: 'idle' };
      assert.equal(body.action, 'status');
      if (attempts) return { id, direction, state: 'failed', receipt, problem: 'startup' };
      return { id, direction, state: 'done', receipt, resumable: true,
        activation: { serverId, serverName: 'Imported', httpPort: 8097, previous: '/previous' } };
    }, true, undefined, async expected => {
      assert.equal(expected, serverId);
      attempts++;
      if (recovery === 'rollback') return 'previous';
      if (attempts <= 20) throw Error('request');
      return 'ready';
    });
    const decision = await flow.submit({ location: 'local' }, signal);
    assert.ok(decision.blocks.some(block => block.kind === 'warning' && /Before switching back, save changes/.test(block.text)));
    assert.match(decision.details.text, /previous.*MEDIAMANAGER_TARGET.*database and artwork.*not merged/s);
    assert.deepEqual(sent, ['status']);
    let page = await flow.submit({ decision: 'switch' }, signal);
    while (page.pollIntervalMs && attempts < 22) page = await flow.poll(signal);
    assert.equal(page.returnToSignIn, undefined);
    assert.equal(page.pollIntervalMs, undefined);
    if (recovery === 'rollback') {
      assert.match(page.description, /Switch failed.*previous server.*\/ready/s);
      assert.equal(page.submitLabel, undefined);
      assert.deepEqual(sent, ['status', 'activate', 'status']);
    } else {
      assert.match(page.description, /address and port.*8097.*save changes/s);
      assert.doesNotMatch(page.description, /\/previous|MEDIAMANAGER_TARGET/);
      assert.match(page.details.text, /\/previous.*MEDIAMANAGER_TARGET.*database and artwork.*not merged/s);
      assert.ok(page.description.includes(serverId));
      assert.doesNotMatch(page.description, /sign in with a Jellyfin account/);
      const verified = await flow.submit({}, signal);
      assert.equal(verified.returnToSignIn, true);
      assert.deepEqual(sent, ['status', 'activate']);
    }
    await flow.dispose();
  }
});

test('a failed launch preserves the reviewed import, requires fresh consent and never replays the transfer', async () => {
  const signal = new AbortController().signal;
  for (const close of [false, true]) {
    const direction = 'from-jellyfin', id = randomUUID(), serverId = randomUUID(), sent = [];
    const receipt = { output: '/ready', schema: 'imported', serverId, verified: true, storage: '/ready.storage.json' };
    const activation = { serverId, serverName: 'Imported', httpPort: 8097, previous: '/previous', remote: true };
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      sent.push(body.action);
      if (body.action === 'activate') {
        assert.deepEqual(body, { action: 'activate', id, serverId, confirm: true, remote: true });
        return { id, state: 'switching' };
      }
      assert.equal(body.action, 'status');
      return { id, direction, receipt, activation, resumable: true,
        ...sent.length === 1 ? { state: 'done' } : { state: 'failed', problem: 'startup' } };
    }, true, undefined, async expected => {
      assert.equal(expected, serverId);
      return sent.length < 4 ? 'previous' : 'ready';
    });
    await flow.submit({ location: 'local' }, signal);
    await flow.submit({ decision: 'switch' }, signal);
    for (let index = 0; index < 2; index++) assert.ok((await flow.poll(signal)).pollIntervalMs);
    const failure = await flow.poll(signal);
    assert.equal(failure.pollIntervalMs, undefined);
    assert.equal(failure.returnToSignIn, undefined);
    assert.match(failure.description, /Switch failed.*port and mounts.*imported database.*8097.*remote connections/s);
    assert.match(failure.details.text, /setup-resume.json.*\/previous.*\/ready/s);
    assert.doesNotMatch(failure.description + failure.details.text, /sign in with a Jellyfin account/);
    assert.deepEqual(defaultValuesForSchema(failure.schema), { decision: 'stay' });
    assert.deepEqual(sent, ['status', 'activate', 'status']);
    if (!close) {
      const again = await flow.submit({ decision: 'switch' }, signal);
      assert.ok(again.pollIntervalMs);
      assert.equal((await flow.poll(signal)).returnToSignIn, true);
    }
    await flow.dispose();
    assert.deepEqual(sent, ['status', 'activate', 'status', ...close ? [] : ['activate']]);
  }
});

test('a failed switch without a fresh server offer keeps the verified import location out of the retry path', async () => {
  const direction = 'from-emby', id = randomUUID();
  const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
    if (body.action === 'acknowledge') return { state: 'idle' };
    assert.equal(body.action, 'status');
    return { direction, id, state: 'failed', problem: 'startup',
      receipt: { output: '/ready', report: '/ready/exchange/report.json', verified: true } };
  });
  const result = await flow.submit({ location: 'local' }, new AbortController().signal);
  assert.match(result.description, /Switch failed.*previous server.*\/ready.*exchange\/report\.json/s);
  assert.equal(result.submitLabel, undefined);
  await flow.dispose();
});

test('return instructions keep the current mount and the required native path distinct after reconnecting', async () => {
  const signal = new AbortController().signal;
  for (const product of ['Emby', 'Jellyfin']) {
    const direction = 'to-' + product.toLowerCase(), id = randomUUID();
    const folders = [
      { root: '/mounted', identityRoot: '/mounted', status: 'readable', rcloneMount: '/mounted', returnAction: 'keep-rclone-mounted' },
      { root: '/current/movies', identityRoot: '/original', status: 'readable', rcloneMount: '/current', returnAction: 'restore-original-path' },
      { root: '/music', identityRoot: '/music', status: 'virtual', returnAction: 'restore-original-path' },
    ];
    let finished = false;
    const open = () => migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      if (body.action === 'review') return { id, plan: { direction, output: '/new', source: '/old', serverId: randomUUID(),
        availableBytes: '1024', managerAccounts: [], embyAccounts: [], storage: { folders, ready: false } } };
      assert.equal(body.action, 'status');
      if (!finished) return { state: 'idle', workspace: '/local' };
      return { id, direction, state: 'done', receipt: { ready: false, verified: true, output: '/new', returnFolders: folders,
        issues: 0, conflicts: 0, loginReviews: 0, issueCounts: {
          conflict: 0, missing: 0, external: 0, 'origin-only': 0, 'requires-action': 0, retained: 0, inferred: 0,
        } } };
    });
    const route = { location: 'local', source: 'host', target: 'host', storage: 'mount' };
    const flow = open();
    await flow.submit(route, signal);
    const before = await flow.submit({ name: 'new' }, signal);
    finished = true;
    const after = await open().submit(route, signal);
    for (const page of [before, after]) {
      assert.match(page.description, /MediaManager · \/current\/movies/);
      assert.ok(page.description.includes(product + ' · /original'));
      assert.match(page.description, /Restore the original path before scanning/);
      assert.match(page.description, /Keep this mount available/);
      assert.match(page.description, /storage connections for this virtual folder/);
      assert.doesNotMatch(page.description, /\/original → \/current/);
    }
    assert.equal(after.title, 'Restore media paths');
    const [notice] = migrationBody(after);
    assert.equal(notice.kind, 'warning');
    assert.ok(notice.text.indexOf('/original') < notice.text.indexOf('/mounted'));
    assert.equal(after.schema, undefined);
  }
});

test('a stopped writer keeps the remount warning before paths, reports and reinstall instructions', async () => {
  const route = { location: 'local', source: 'host', target: 'host', storage: 'mount' };
  const signal = new AbortController().signal;
  const folder = { root: '/manager/videos', identityRoot: '/original/videos', status: 'readable', returnAction: 'restore-original-path' };
  const result = async (returnFolders, locale = 'en-US') => {
    const direction = 'to-jellyfin';
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale }, async body => {
      assert.equal(body.action, 'status');
      return { id: randomUUID(), direction, state: 'done', receipt: { verified: true, ready: true, returnFolders,
        output: '/handover', metadata: '/artwork', managedSetup: true, handedOff: true, arguments: ['--datadir', '/ready'] } };
    });
    return flow.submit(route, signal);
  };
  // Even an inconsistent ready flag cannot override an explicit remapping.
  const page = await result([folder]);
  assert.equal(page.title, 'Restore media paths');
  const [stopped, remount] = migrationBody(page);
  assert.match(stopped.text, /has stopped writing/);
  assert.equal(remount.kind, 'warning');
  assert.match(remount.text, /MediaManager · \/manager\/videos.*Jellyfin · \/original\/videos/s);
  assert.match(page.description, /Restore the original path.*\/handover.*\/artwork.*--setup-after-handoff/s);
  assert.doesNotMatch(page.description, /--datadir/);
  assert.equal(page.submitLabel, undefined);
  assert.equal((await result([folder], 'zh-CN')).title, '恢复媒体路径');
  const direct = await result([]);
  assert.equal(direct.title, 'Verification complete');
  assert.match(direct.description, /--datadir/);
});

test('all return paths remain readable after the handoff listener stops, with remounts first and no repeat request', async () => {
  const signal = new AbortController().signal;
  for (const direction of ['to-jellyfin', 'to-emby']) for (const handedOff of [true, false]) {
    const calls = [];
    const mappings = Array.from({ length: 140 }, (_, i) => ({ root: '/manager/videos/' + i,
      identityRoot: '/original/videos/' + i, status: 'readable', returnAction: 'restore-original-path' }));
    const keep = { root: '/keep/music', identityRoot: '/keep/music', status: 'readable',
      rcloneMount: '/drive/music', returnAction: 'keep-rclone-mounted' };
    const long = { ...mappings[0], root: '/manager/' + 'one/'.repeat(1010), identityRoot: '/original/' + 'two/'.repeat(1010) };
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      calls.push(body.action);
      assert.deepEqual(calls, ['status']);
      return { id: randomUUID(), direction, state: 'done', receipt: { verified: true, ready: true, handedOff,
        output: '/handover', metadata: '/artwork', managedSetup: true, returnFolders: [keep, ...mappings, long],
        arguments: ['--datadir', '/ready'], issues: 0, conflicts: 0, loginReviews: 0,
        issueCounts: { conflict: 0, missing: 0, external: 0, 'origin-only': 0, 'requires-action': 0, retained: 0, inferred: 0 } } };
    });
    const route = { location: 'local', source: 'host', target: 'host', storage: 'mount' };
    const first = await flow.submit(route, signal);
    assert.match(first.description, /Restore the original path.*\/handover/s);
    if (handedOff) assert.match(first.description, /has stopped writing.*\/artwork.*--setup-after-handoff/s);
    const second = await flow.submit({}, signal);
    assert.equal((await flow.submit({ navigation: 'back' }, signal)).description, first.description);
    let page = await flow.submit({}, signal);
    assert.equal(page.description, second.description);
    const pages = [first];
    for (;;) {
      pages.push(page);
      assert.ok(pages.length <= 12);
      if (page.submitLabel === 'First page') break;
      assert.equal(page.submitLabel, 'Next page');
      page = await flow.submit({ navigation: 'continue' }, signal);
    }
    assert.equal((await flow.submit({ navigation: 'continue' }, signal)).description, first.description);
    for (const [i, step] of pages.entries()) {
      assert.equal(step.title, 'Restore media paths');
      assert.ok(step.description.length <= 8192 && step.blocks.length <= 128);
      const body = migrationBody(step);
      assert.equal(body.some(block => block.text.includes('has stopped writing')), handedOff);
      assert.equal(body[handedOff ? 1 : 0].kind, 'warning');
      assert.ok(step.description.includes('Result · ' + (i + 1) + ' / ' + pages.length));
      assert.doesNotMatch(step.description, /manual inventory|--datadir|\/ready/);
      if (i) assert.ok(step.formButtons && validateUiSchema(step.schema).valid);
    }
    const text = pages.map(step => step.description).join('\n');
    assert.deepEqual(text.match(/\/manager\/videos\/\d+/g), mappings.map(folder => folder.root));
    assert.deepEqual(text.match(/\/original\/videos\/\d+/g), mappings.map(folder => folder.identityRoot));
    for (const path of [long.root, long.identityRoot, keep.root, keep.rcloneMount]) assert.equal(text.split(path).length, 2);
    assert.ok(text.indexOf(long.root) < text.indexOf(long.identityRoot) && text.indexOf(long.identityRoot) < text.indexOf(keep.root));
    assert.deepEqual(calls, ['status']);
  }
});

test('a long Jellyfin launch list keeps each option beside its path on a verified receipt', async () => {
  const signal = new AbortController().signal, direction = 'to-jellyfin';
  const root = '/work/' + 'folder/'.repeat(422);
  const args = ['data', 'config', 'cache', 'log'].flatMap(name => ['--' + name + 'dir', root + name]);
  const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
    assert.equal(body.action, 'status');
    return { id: randomUUID(), direction, state: 'done', receipt: { output: root, verified: true, ready: true,
      metadata: '/artwork', handedOff: true, arguments: args } };
  });
  let page = await flow.submit({ location: 'local' }, signal);
  const pairs = [];
  for (let i = 0; i < 6; i++) {
    assert.equal(page.title, 'Verification complete');
    assert.ok(page.description.length <= 8192);
    const [stopped, ...rest] = migrationBody(page);
    assert.match(stopped.text, /has stopped writing/);
    pairs.push(...rest.filter(row => row.text.startsWith('--')).map(row => row.text));
    if (page.submitLabel === 'First page') break;
    page = await flow.submit({ navigation: 'continue' }, signal);
  }
  assert.equal(page.submitLabel, 'First page');
  assert.deepEqual(pairs, [0, 2, 4, 6].map(i => args[i] + '\n' + args[i + 1]));
});

test('returning to Emby distinguishes new accounts from problems that prevent starting the server', async () => {
  const direction = 'to-emby', id = randomUUID();
  const show = async (ready, missing, loginNames) => {
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      assert.equal(body.action, 'status');
      return { id, direction, state: 'done', receipt: { ready, verified: false, output: '/returned',
        issues: 1 + missing, conflicts: 0, loginReviews: 1, loginNames, issueCounts: {
          conflict: 0, missing, external: 0, 'origin-only': 0, 'requires-action': 1, retained: 0, inferred: 0,
        } } };
    });
    return flow.submit({ location: 'local' }, new AbortController().signal);
  };
  const login = await show(true, 0, ['New member']);
  assert.equal(login.title, 'Account review required');
  assert.match(login.description, /no previous Emby login.*• New member/s);
  assert.match(login.description, /Use the new folder as Emby program data/);
  assert.doesNotMatch(login.description, /Resolve all issues/);
  assert.equal(login.submitLabel, undefined);
  for (const blocked of [await show(false, 0), await show(true, 1, ['New member'])]) {
    assert.equal(blocked.title, 'Review on the server');
    assert.doesNotMatch(blocked.description, /Use the new folder as Emby program data/);
  }
  await assert.rejects(show(true, 0, ['one', 'two']), /response/);
});

test('long Emby login lists remain readable without contacting a stopped writer or authorizing a switch', async () => {
  const signal = new AbortController().signal;
  const loginNames = Array.from({ length: 330 }, (_, i) => 'Member ' + i + ' ' + 'x'.repeat(48));
  const loginReviews = loginNames.length, id = randomUUID(), serverId = randomUUID();
  const issueCounts = { conflict: 0, missing: 0, external: 0, 'origin-only': 0, 'requires-action': loginReviews, retained: 0, inferred: 0 };
  for (const direction of ['from-emby', 'to-emby']) {
    const inbound = direction === 'from-emby', calls = [];
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      calls.push(body);
      if (body.action !== 'status') return { id, state: 'switching' };
      return { id, direction, state: 'done',
        ...inbound && { activation: { disabledAccounts: loginReviews, loginNames, serverId, serverName: 'Imported', httpPort: 8096 } },
        receipt: { ready: true, verified: false, output: '/returned', report: '/private/report.json',
          issues: loginReviews, conflicts: 0, loginReviews, issueCounts,
          ...!inbound && { handedOff: true, loginNames, metadata: '/artwork', managedSetup: true, returnFolders: [
            { root: '/current', identityRoot: '/original', status: 'readable', returnAction: 'restore-original-path' },
          ] } } };
    });
    const first = await flow.submit({ location: 'local', source: 'host', target: 'host', storage: 'disk' }, signal);
    let page = first;
    const submit = async values => {
      if (page.schema) {
        assert.ok(validateUiSchema(page.schema).valid);
        values = pluginInputValues(page.schema, { ...defaultValuesForSchema(page.schema), ...values });
      }
      page = await flow.submit(values, signal);
    };
    const seen = [];
    for (let i = 0; ; i++) {
      assert.ok(i < 12 && page.description.length <= 8192 && page.blocks.length <= 128);
      assert.doesNotMatch(JSON.stringify(page), /switchServer|manual inventory/);
      if (!inbound) {
        assert.match(page.description, /has stopped writing.*Restore the original path/s);
        if (!i) assert.match(page.description, /--setup-after-handoff.*\/current.*\/original/s);
      }
      seen.push(...migrationBody(page).filter(block => block.text.startsWith('• Member ')).map(block => block.text.slice(2)));
      if (page.submitLabel === (inbound ? 'Review' : 'First page')) break;
      assert.equal(page.submitLabel, 'Next page');
      await submit({});
    }
    assert.deepEqual(seen, loginNames);
    const last = page.description;
    await submit({});
    if (!inbound) {
      assert.equal(page.description, first.description);
      assert.equal(calls.length, 1);
      continue;
    }
    assert.equal(defaultValuesForSchema(page.schema).switchServer, false);
    await submit({ navigation: 'back', switchServer: true });
    assert.equal(page.description, last);
    await submit({});
    assert.equal(calls.length, 1);
    assert.equal(defaultValuesForSchema(page.schema).switchServer, false);
    await submit({ switchServer: true });
    assert.equal(page.title, 'Switch requested');
    assert.deepEqual(calls.slice(1), [{ action: 'activate', id, serverId, confirm: true, remote: false }]);
  }
});

test('database-only SSH delivery is opt-in and bound to the receiver advertised by the server', async () => {
  const receiver = 'remote-library', output = '/private/returned.db', id = randomUUID(), serverId = randomUUID();
  const signal = new AbortController().signal;
  for (const location of ['local', 'transfer', 'ssh']) {
    let sent = false;
    const flow = migrationFlow({ guideTopic: 'to-jellyfin', address: 'https://library.invalid', locale: 'en-US' }, async body => {
      if (body.action === 'status') return sent ? { direction: 'to-jellyfin', id, state: 'done',
        receipt: { verified: true, serverId, output, receiver, streamSha256: 'a'.repeat(64), databaseOnly: true,
          pendingLogins: location === 'ssh' ? 2 : 0 } }
        : { state: 'idle', schema: 'media', workspace: '/local', receiver };
      if (body.action === 'review') {
        assert.equal(body.receiver, true);
        assert.equal(body.schema, undefined);
        assert.equal(body.stopped, undefined);
        return { id, plan: { direction: body.direction, receiver, output, source: '/source', serverId,
          availableBytes: '10737418240', schema: 'media', embyAccounts: [], managerAccounts: [],
          pendingLogins: location === 'ssh' ? 2 : 0 } };
      }
      if (body.action === 'acknowledge') return { state: 'idle' };
      assert.equal(body.action, 'execute');
      assert.equal(body.id, id);
      assert.equal(body.transfer, true);
      sent = true;
      return { id, state: 'running', direction: 'to-jellyfin' };
    });
    const paths = await flow.submit({ location, storage: 'disk', source: 'host', target: 'host' }, signal);
    const option = paths.schema.sections[0].fields.find(field => field.id === 'receiver');
    if (location === 'local') { assert.equal(option, undefined); continue; }
    assert.equal(option.defaultValue, false);
    const review = await flow.submit({ receiver: true }, signal);
    assert.match(review.description, /SSH · remote-library/);
    assert.match(review.description, /10.00 GiB/);
    assert.deepEqual(review.blocks.filter(block => block.kind === 'path' || block.kind === 'fact'), [
      { kind: 'path', label: 'Source', text: '/source\nID · ' + serverId },
      { kind: 'path', label: 'SSH · remote-library', text: output },
      { kind: 'fact', label: 'Available space', text: '10.00 GiB' },
    ]);
    assert.ok(review.blocks.some(block => block.kind === 'warning' && block.text.includes('only the database')));
    assert.equal(review.blocks.map(block => (block.label ? block.label + '\n' : '') + block.text).join('\n\n'), review.description);
    assert.equal(review.description.includes('2 · These Emby users'), location === 'ssh');
    const approve = { confirm: true };
    const unconfirmed = await flow.submit(approve, signal);
    const [notice] = migrationBody(unconfirmed);
    assert.equal(notice.kind, 'warning');
    assert.match(notice.text, /Confirm the SSH destination/);
    assert.equal(sent, false);
    assert.equal((await flow.submit({ ...approve, transfer: true }, signal)).title, 'Migration in progress');
    const result = await flow.submit({}, signal);
    assert.ok(sent);
    assert.match(result.description, /only the database/);
    assert.match(result.description, /SHA-256/);
    assert.equal(result.description.includes('2 · These Emby users'), location === 'ssh');
    assert.doesNotMatch(result.description, /MEDIAMANAGER_INSTANCE/);
  }
});

test('a verified SSH database retains every mount and digest without retiring a rejected receipt', async () => {
  const direction = 'to-jellyfin', signal = new AbortController().signal;
  const id = randomUUID(), serverId = randomUUID(), digest = 'b'.repeat(64);
  const empty = { root: '/movies/Classics', identityRoot: '/movies/Classics', status: 'empty', returnAction: 'restore-original-path' };
  const keep = { root: '/music', identityRoot: '/music', rcloneMount: '/music', status: 'readable', returnAction: 'keep-rclone-mounted' };
  for (const size of [1, 150]) for (const valid of [false, true]) {
    const folders = [empty, ...Array.from({ length: size - 1 }, (_, i) => ({ ...empty, status: 'readable',
      root: '/current/disc-' + i + '/', identityRoot: '/original/disc-' + i + '/' }))];
    const calls = [];
    const flow = migrationFlow({ guideTopic: direction, address: 'https://library.invalid', locale: 'en-US' }, async body => {
      calls.push(body.action);
      if (body.action === 'acknowledge') {
        assert.equal(body.id, id);
        return { state: 'idle' };
      }
      assert.equal(body.action, 'status');
      return { id, direction, state: 'done', receipt: { verified: true, serverId, output: '/delivery/returned.db',
        receiver: 'studio', databaseOnly: true, streamSha256: valid ? digest : digest.slice(1), returnFolders: [keep, ...folders] } };
    });
    const route = { location: 'transfer', target: 'host', source: 'host', storage: 'mount' };
    if (!valid) {
      await assert.rejects(flow.submit(route, signal), /response/);
      await flow.dispose();
      assert.deepEqual(calls, ['status']);
      continue;
    }
    let page = await flow.submit(route, signal);
    const pages = [];
    for (;;) {
      assert.equal(page.title, 'Restore media paths');
      assert.match(page.description, /only the database/);
      assert.ok(migrationBody(page).some(block => block.kind === 'warning' && block.text.includes('Restore the original path')));
      assert.ok(page.description.length <= 8192 && page.blocks.length <= 128);
      pages.push(page.description);
      assert.ok(pages.length <= 10);
      if (page.submitLabel !== 'Next page') break;
      page = await flow.submit({ navigation: 'continue' }, signal);
    }
    assert.equal(pages.length > 1, size > 1);
    const text = pages.join('\n');
    assert.ok(text.includes('SSH · studio\n/delivery/returned.db') && text.includes('SHA-256 · ' + digest));
    assert.ok(text.includes('ID · ' + serverId) && text.indexOf('/music') > text.indexOf('/movies/Classics'));
    for (const folder of [keep, ...folders]) assert.ok(text.includes(folder.root) && text.includes(folder.identityRoot));
    assert.deepEqual(calls, ['status']);
    await flow.dispose();
    assert.deepEqual(calls, ['status', 'acknowledge']);
  }
});

test('a private installation needs its own receiver, explicit file consent and a matching full receipt', async () => {
  const signal = new AbortController().signal;
  for (const scenario of ['normal', 'wrong-plan', 'wrong-receipt', 'wrong-output', 'database', 'receiver-space',
    'receiver-generation', 'receiver-destination']) {
    const id = randomUUID(), serverId = randomUUID(), output = '/private/received';
    const full = scenario !== 'database', receiver = full ? 'private-host' : 'database-host';
    let sent = false, acknowledged = false;
    const flow = migrationFlow({ guideTopic: 'to-jellyfin', address: 'https://library.invalid', locale: 'en-US' }, async body => {
      if (body.action === 'status' && sent && scenario.startsWith('receiver-'))
        return { id, direction: 'to-jellyfin', state: 'failed', problem: scenario };
      if (body.action === 'status') return sent ? { id, direction: 'to-jellyfin', state: 'done',
        receipt: { verified: true, serverId, receiver, streamSha256: 'a'.repeat(64), output: scenario === 'wrong-output' ? '/other' : output,
          ...full && scenario !== 'wrong-receipt' ? { wholeInstance: true, generation: 'f'.repeat(64), sent: 5, reused: 73 }
            : { databaseOnly: true } } }
        : { state: 'idle', workspace: '/local', instanceReceiver: 'private-host', receiver: 'database-host' };
      if (body.action === 'review') {
        assert.equal(body.receiver, full ? 'instance' : true);
        assert.ok(!['name', 'delivery', 'output', 'source'].some(key => key in body));
        return { id, plan: { direction: body.direction, serverId, output, receiver, source: '/source',
          availableBytes: '10485760', wholeInstance: full && scenario !== 'wrong-plan', resuming: full,
          embyAccounts: [], managerAccounts: [] } };
      }
      if (body.action === 'acknowledge') { acknowledged = true; return { state: 'idle' }; }
      assert.equal(body.action, 'execute');
      assert.equal(body.transferInstance, full ? true : undefined);
      assert.equal(body.transfer, full ? undefined : true);
      sent = true;
      return { id, direction: 'to-jellyfin', state: 'running' };
    });
    const page = await flow.submit({ location: 'transfer', target: 'docker', source: 'host', storage: 'mount' }, signal);
    assert.ok(validateUiSchema(page.schema).valid);
    assert.equal(defaultValuesForSchema(page.schema).delivery, 'local');
    const choice = Object.freeze({ delivery: full ? 'instance' : 'database', name: 'unused' });
    const choose = () => flow.submit(choice, signal);
    if (scenario === 'wrong-plan') { await assert.rejects(choose(), /response/); continue; }
    const review = await choose();
    assert.ok(validateUiSchema(review.schema).valid);
    assert.equal(review.description.includes('check the existing files'), full);
    assert.equal(review.description.includes('only the database'), !full);
    const consent = { confirm: true, transfer: !full, transferInstance: full };
    assert.match((await flow.submit({ confirm: true, transfer: full, transferInstance: !full }, signal)).description,
      /Confirm the SSH destination/);
    assert.equal(sent, false);
    await flow.submit(consent, signal);
    assert.ok(sent);
    if (scenario.startsWith('wrong-')) {
      await assert.rejects(flow.submit({}, signal), /response/);
      await flow.dispose();
      assert.equal(acknowledged, false);
      continue;
    }
    const result = await flow.submit({}, signal);
    if (scenario.startsWith('receiver-')) {
      assert.equal(result.title, 'Review on the server');
      assert.equal(migrationBody(result)[0].kind, 'warning');
      assert.match(result.description, scenario === 'receiver-space' ? /Keep the files already transferred.*free up space/
        : scenario === 'receiver-destination' ? /SSH destination changed.*mounted drive/
        : /no longer matches.*empty destination/);
      assert.equal(result.submitLabel, undefined);
      await flow.dispose();
      continue;
    }
    assert.equal(result.title, 'Verification complete');
    if (full) {
      assert.match(result.description, /Verified files reused · 73/);
      assert.match(result.description, /--datadir\n\/private\/received\/instance\/data/);
    } else assert.match(result.description, /only the database/);
    await flow.dispose();
  }
});

test('Emby review hides private evidence and distinguishes follow-ups without an extra account prompt', async () => {
  const signal = new AbortController().signal;
  const counts = { conflict: 0, missing: 0, external: 0, 'origin-only': 0, 'requires-action': 1, retained: 0, inferred: 0 };
  const actions = [], id = randomUUID(), serverId = randomUUID();
  const review = async (issueCounts, locale = 'en-US', loginNames = ['Needs attention'], playbackNotes = 0, loginReviews = 1, originOnlyCounts) => {
    const flow = migrationFlow({ guideTopic: 'from-emby', address: 'https://library.invalid', locale }, async request => {
      if (request.action === 'status') return { state: 'done', direction: 'from-emby', id, activation: { disabledAccounts: loginReviews, loginNames, serverId },
        receipt: { output: '/migration/new', report: '/migration/private/report.json', verified: false, ready: true, loginReviews, playbackNotes,
          issues: Object.values(issueCounts).reduce((a, b) => a + b, 0), conflicts: issueCounts.conflict, issueCounts,
          originOnlyCounts, evidence: 'PRIVATE-EVIDENCE' } };
      actions.push(request);
      return { id, state: 'switching' };
    });
    const result = await flow.submit({ source: 'host', target: 'host', storage: 'disk', location: 'local' }, signal);
    assert.doesNotMatch(result.description, /PRIVATE-EVIDENCE/);
    return { flow, result };
  };
  const all = { conflict: 1, missing: 2, external: 3, 'origin-only': 4, 'requires-action': 6, retained: 7, inferred: 8 };
  const blocked = (await review(all)).result;
  assert.equal(blocked.schema, undefined);
  assert.doesNotMatch(blocked.description, /Needs attention/);
  assert.match(blocked.description, /2 · Missing files/);
  assert.match(blocked.description, /5 · Manual changes/);
  assert.doesNotMatch(blocked.description, /MEDIAMANAGER_INSTANCE/);
  assert.match((await review(all, 'zh-CN')).result.description, /4 · 仅原端保留/);
  const grouped = groups => review(all, 'zh-CN', ['Needs attention'], 0, 1, groups);
  const { result: detailed } = await grouped({ fieldLocks: 1, sortTitles: 2, other: 1 });
  assert.match(detailed.description, /4 · 仅原端保留[^\n]*\n• 排序标题 · 2\n• 字段锁定 · 1\n• 其他记录 · 1/);
  assert.equal(detailed.schema, undefined);
  assert.doesNotMatch(detailed.description, /Needs attention|fieldLocks|sortTitles/);
  for (const invalid of [null, [], { 'PRIVATE-EVIDENCE': 4 }, { toString: 4 }, { artwork: '4' },
    { library: 3 }, { library: 2.5, tracks: 1.5 }, { library: -1, tracks: 5 }, { library: 4, other: 0 }])
    await assert.rejects(grouped(invalid), /response/);
  await assert.rejects(review({ ...counts, 'requires-action': 0 }), /response/);
  await assert.rejects(review({ ...counts, unknown: 1 }), /response/);
  await assert.rejects(review(counts, 'en-US', []), /response/);
  await assert.rejects(review(counts, 'en-US', [{}]), /response/);
  await assert.rejects(review({ ...counts, missing: 1 }, 'en-US', ['Reader'], 1), /response/);
  const retained = { ...counts, 'origin-only': 2, retained: 1 };
  const mixed = (await review(retained, 'en-US', ['Reader'], 3)).result;
  assert.match(mixed.description, /You can switch now/);
  assert.match(mixed.description, /• Reader/);
  assert.doesNotMatch(mixed.description, /Resolve all issues/);
  assert.deepEqual(mixed.schema.sections[0].fields.map(field => field.id), ['switchServer']);
  const playback = (await review({ ...retained, 'requires-action': 0 }, 'en-US', [], 3, 0)).result;
  assert.equal(playback.title, 'Check playback details');
  assert.doesNotMatch(playback.description, /Set passwords/);
  assert.equal((await review(retained, 'en-US', ['Reader'], 2)).result.schema, undefined);
  assert.match((await review(counts, 'zh-CN', ['张\n三'])).result.description, /• 张�三/);
  const { flow, result } = await review(counts);
  assert.equal(result.title, 'Account review required');
  assert.match(result.description, /• Needs attention/);
  assert.deepEqual(result.schema.sections[0].fields.map(field => field.id), ['switchServer']);
  assert.deepEqual(actions, []);
  const accepted = await flow.submit({ switchServer: true }, signal);
  assert.equal(accepted.title, 'Switch requested');
  assert.deepEqual(actions, [{ action: 'activate', id, serverId, confirm: true, remote: false }]);
});

test('all guide translations cover the same offline instructions and command examples', () => {
  const parsed = validatePluginManifest(manifest);
  assert.ok(parsed.valid, JSON.stringify(parsed.errors));
  assert.deepEqual(guide.topics.map(topic => topic.id), ['create', 'from-jellyfin', 'from-emby', 'to-jellyfin', 'to-emby']);
  const original = localizeConnectionGuide(guide, 'en-US');
  for (const locale of Object.keys(manifest.localizedNames)) {
    const translated = localizeConnectionGuide(guide, locale);
    assert.notEqual(translated.title, original.title);
    for (const [i, topic] of translated.topics.entries()) {
      assert.notEqual(topic.title, original.topics[i].title);
      assert.notEqual(topic.action.label, original.topics[i].action.label);
      assert.notEqual(topic.details.label, original.topics[i].details.label);
      assert.equal(topic.steps[topic.details.at].id, 'host');
      assert.deepEqual(Object.keys(topic.action), ['label']);
      for (const [j, step] of topic.steps.entries()) {
        assert.notEqual(step.text, original.topics[i].steps[j].text);
        assert.equal(step.example, original.topics[i].steps[j].example);
      }
    }
  }
  assert.deepEqual(JSON.parse(guide.steps.map.example), { users: { sourceGUID: 'targetGUID' } });
  assert.match(guide.steps['import-em'].example, /--admin-user Alice$/);
  assert.match(guide.steps['import-em'].text, /--admin-password-env MM_NEW_PASSWORD/);
  assert.match(guide.steps['export-em'].example, /--template .* --identity-map /);
  assert.match(guide.steps.stream.example, /db:send .*--expect-server-id ID" \| npm --silent run db:receive .*--expect-server-id ID$/);
});

// Chromium can discard a worker's response body between the headers event
// and Network.getResponseBody. Forward the actual request once and retain the
// server bytes before giving the unmodified response to that worker.
async function submitAndRead(page, base, path, button, action) {
  const endpoint = url => url.origin === base && url.pathname === path;
  const matches = request => request.method() === 'POST' && endpoint(new URL(request.url()))
    && (!action || request.postDataJSON().action === action);
  const replies = [];
  async function capture(route) {
    if (!matches(route.request())) return route.fallback();
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    try {
      replies.push(await response.body());
      await route.fulfill({ response });
    } finally { await response.dispose(); }
  }
  await page.route(endpoint, capture);
  try {
    const [response] = await Promise.all([
      page.waitForResponse(item => matches(item.request())), button.click(),
    ]);
    assert.equal(response.status(), 200);
    assert.equal(replies.length, 1);
    return JSON.parse(replies[0].toString('utf8'));
  } finally { await page.unroute(endpoint, capture); }
}

async function openServerManager(page) {
  await librarySettings(page, 1).click();
  // The empty library has a second shortcut behind the settings dialog.
  await page.getByRole('region', { name: 'Sources', exact: true })
    .getByRole('button', { name: 'Manage server', exact: true }).click();
}

// Keep the first real scan observable even when the runner can probe the
// entire library before the browser recovers from the lost response.
async function firstScanEnvironment(work, env) {
  const executable = join(work, 'ffprobe');
  await symlink(execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim(), executable + '.real');
  await writeFile(executable, `#!/bin/sh
set -eu
for arg in "$@"; do
  if [ "$arg" = "-show_streams" ] && [ -f "$0.hold" ]; then
    touch "$0.started"
    while [ -f "$0.hold" ]; do
      kill -0 "$PPID"
      sleep 0.05
    done
    break
  fi
done
exec "$0.real" "$@"
`, { flag: 'wx', mode: 0o700 });
  return { ...env, PATH: work + ':' + env.PATH };
}

async function verifyBusyBackup(base, token) {
  assert.ok(token);
  const headers = { Authorization: 'MediaBrowser Token="' + token + '"' };
  const request = (path, options) => fetch(base + path, { headers, signal: AbortSignal.timeout(5000), ...options });
  const tasks = await request('/ScheduledTasks');
  assert.equal(tasks.status, 200);
  assert.equal((await tasks.json()).find(item => item.Key === 'RefreshLibrary')?.State, 'Running');
  const rejected = await request('/Backup/Create', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ Database: true }) });
  assert.equal(rejected.status, 500);
  assert.equal(rejected.headers.get('x-mediamanager-backup'), 'library-scan');
  assert.match(rejected.headers.get('content-type'), /^text\/plain\b/);
  assert.equal(await rejected.text(), 'Error processing request.');
  const listing = await request('/Backup');
  assert.equal(listing.status, 200);
  assert.deepEqual(await listing.json(), []);
}

test('a narrow setup screen reviews a stopped catalog beyond the HTTP body limit before asking for consent',
  { timeout: 120000 }, async t => {
    const cwd = process.env.MEDIAMANAGER_SERVER_ROOT;
    assert.ok(cwd && process.env.MEDIAMANAGER_TEST_POSTGRES);
    const server = file => import(pathToFileURL(resolve(cwd, file)).href);
    const { prepareInstance } = await server('tools/database/prepare-instance.ts');
    const { createInstanceSeed, writeInitialSettings } = await server('src/migration/instance-seed.js');
    const { PostgresDatabase } = await server('src/database/postgres.js');
    const { dropPostgresTestDatabase } = await server('tests/database/postgres-fixture.ts');
    const work = await realpath(await mkdtemp(join(tmpdir(), 'mm-folders-')));
    const instance = join(work, 'instance'), native = join(work, 'stopped'), output = join(work, 'Reviewed');
    const schema = 'folders_' + randomUUID().replaceAll('-', '').slice(0, 20);
    const env = { ...process.env, MEDIAMANAGER_INSTANCE: instance, MEDIAMANAGER_POSTGRES_SCHEMA: schema,
      MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES, MEDIAMANAGER_MIGRATION_WORKSPACE: work,
      MEDIAMANAGER_MIGRATION_JELLYFIN: native };
    delete env.MEDIAMANAGER_STORAGE;
    delete env.MEDIAMANAGER_TARGET;
    let runtime, browser;
    t.after(async () => {
      await browser?.close();
      await runtime?.close();
      const owner = await PostgresDatabase.open({ connectionString: env.MEDIAMANAGER_POSTGRES, schema });
      await dropPostgresTestDatabase(owner);
      await rm(work, { recursive: true, force: true });
    });
    await prepareInstance(['--new', instance, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES', '--schema', schema], env);
    await createInstanceSeed(native, randomUUID().replaceAll('-', ''));
    await writeInitialSettings(native, 8096, false);
    const library = join(native, 'data/root/default/Archive');
    await mkdir(library, { recursive: true });
    const names = Array.from({ length: 132 }, (_, i) => 'volume-' + String(i).padStart(3, '0'));
    const roots = names.map(name => join(work, ...Array(5).fill('collection-'.repeat(10)), name));
    const replacement = join(work, 'relocated');
    await mkdir(replacement);
    await writeFile(join(replacement, 'marker'), 'mounted');
    for (const [i, path] of roots.entries()) {
      await mkdir(path, { recursive: true });
      if (i !== 61 && i !== 82) await writeFile(join(path, 'marker'), 'mounted');
      await writeFile(join(library, names[i] + '.mblink'), path);
    }
    const digest = async () => createHash('sha256').update(await readFile(join(native, 'data/data/jellyfin.db'))).digest('hex');
    const original = await digest();
    runtime = await migrationServer(t, env);
    browser = await chromium.launch();
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 320, height: 480 } });
    page.setDefaultTimeout(15000);
    const dialog = page.locator('.connection-steps'), button = name => dialog.getByRole('button', { name, exact: true });
    const requests = [];
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/Startup/Import')
        requests.push(request.postDataJSON());
    });
    await page.goto(runtime.base);
    await button('Import from Jellyfin').click();
    await button('Continue').click();
    await dialog.getByLabel('New folder', { exact: true }).fill('Reviewed');
    await dialog.getByRole('switch', { name: 'The other server is stopped' }).click();
    const initial = await submitAndRead(page, runtime.base, '/Startup/Import', button('Review'), 'review');
    const ordered = initial.plan.storage.folders.map(row => row.root);
    assert.deepEqual(new Set(ordered), new Set(roots));
    const input = dialog.getByRole('textbox').first();
    await dialog.getByRole('heading', { name: 'Media folders' }).waitFor();
    assert.equal(await input.inputValue(), ordered[0]);
    await input.fill(replacement);
    await button('Next page').click();
    await dialog.getByText('Media folders · 2 / 6', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.getByText('Media folders · 1 / 6', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), replacement);
    for (let i = 1; i < 6; i++) {
      await button('Next page').click();
      await dialog.getByText('Media folders · ' + (i + 1) + ' / 6', { exact: true }).waitFor();
    }
    assert.deepEqual(requests.map(row => row.action), ['status', 'review']);
    await button('Review').click();
    const inventory = dialog.locator('.connection-summary [data-kind=path], .connection-summary [data-kind=warning]');
    await inventory.first().waitFor();
    const batches = requests.filter(row => row.action === 'folders');
    assert.ok(batches.length >= 2 && batches.every(row => row.id === initial.id && JSON.stringify(row).length <= 65536));
    assert.equal(batches[0].more, true);
    assert.ok(batches.at(-1).cursor && !batches.at(-1).more);
    assert.deepEqual(batches.flatMap(row => row.paths), [replacement, ...ordered.slice(1)]);
    const seen = [];
    for (let i = 1; ; i++) {
      assert.ok(i <= roots.length);
      assert.equal(await button('Start migration').count(), 0);
      assert.ok(await dialog.locator('.connection-body').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      seen.push(...await inventory.locator('span').allTextContents());
      if (i === 1) await setupScreen(page, 'jellyfin-many-folders');
      if (!(await button('Next page').count())) break;
      await button('Next page').click();
      await dialog.getByText(new RegExp('^Media folders · ' + (i + 1) + ' / ')).waitFor();
    }
    assert.equal(seen.length, roots.length);
    assert.ok(seen.every((line, i) => line.startsWith(ordered[i])));
    assert.ok(seen[0].includes(replacement));
    await button('Review').click();
    const allow = dialog.getByRole('switch', { name: /I checked the mounts/ });
    await allow.click();
    await page.keyboard.press('Escape');
    await inventory.first().waitFor();
    await button('Review').click();
    await button('Start migration').waitFor();
    assert.equal(await allow.getAttribute('aria-checked'), 'false');
    assert.equal(requests.length, batches.length + 2);
    assert.equal(await digest(), original);
    await assert.rejects(readFile(join(output, 'instance/config/system.xml')), { code: 'ENOENT' });
    assert.equal((await readdir(work)).includes('Reviewed'), false);
  });

test('a blank server connects a folder, reopens it and restores its backup on a new installation',
  { timeout: 360000 }, t => blankSetup(t, 'connect'));
test('the administrator can skip the first library and connect a folder after signing in',
  { timeout: 120000 }, t => blankSetup(t, 'later'));
test('a concurrent library with a different type preserves the draft across a second disconnection',
  { timeout: 120000 }, t => blankSetup(t, 'conflict'));
test('a container rejects the unmapped host path and incorrect WebDAV credentials before opening both read-only roots',
  { timeout: 300000 }, t => blankSetup(t, 'network'));

async function blankSetup(t, mode) {
  const cwd = process.env.MEDIAMANAGER_SERVER_ROOT;
  assert.ok(cwd && process.env.MEDIAMANAGER_TEST_POSTGRES);
  const server = file => import(pathToFileURL(resolve(cwd, file)).href);
  const { prepareInstance } = await server('tools/database/prepare-instance.ts');
  const { PostgresDatabase } = await server('src/database/postgres.js');
  const { dropPostgresTestDatabase } = await server('tests/database/postgres-fixture.ts');
  const work = await realpath(await mkdtemp(join(tmpdir(), 'mm-blank-')));
  const firstData = mode === 'network' ? join(work, 'managed') : undefined;
  const instance = join(firstData ?? work, 'instance'), media = join(work, 'Films');
  const offsite = join(work, 'backup-target');
  await mkdir(offsite);
  const schema = 'setup_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const schemas = [schema];
  const env = { ...process.env, MEDIAMANAGER_INSTANCE: instance, MEDIAMANAGER_POSTGRES_SCHEMA: schema,
    MEDIAMANAGER_BACKUP_EXPORT: offsite,
    MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES };
  delete env.MEDIAMANAGER_STORAGE;
  delete env.MEDIAMANAGER_TARGET;
  delete env.MEDIAMANAGER_RECOVERY_KEY;
  delete env.MEDIAMANAGER_RECOVERY_STORAGE;
  delete env.MEDIAMANAGER_RECOVERY_ARCHIVE;
  const browser = await chromium.launch();
  let running;
  t.after(async () => {
    await browser.close();
    await running?.close();
    for (const name of schemas) {
      const owner = await PostgresDatabase.open({ connectionString: env.MEDIAMANAGER_POSTGRES, schema: name });
      await owner.close();
      await dropPostgresTestDatabase(owner);
    }
    await rm(work, { recursive: true, force: true });
  });
  await mkdir(media);
  if (firstData) await mkdir(firstData);
  if (mode === 'conflict') {
    const storage = JSON.parse(guide.steps.storage.example);
    storage.instances[0].config.root = media;
    Object.assign(storage.prefixes[0], { identityRoot: media, style: 'posix', caseSensitive: true });
    env.MEDIAMANAGER_STORAGE = join(work, 'storage.json');
    await writeFile(env.MEDIAMANAGER_STORAGE, JSON.stringify(storage), { flag: 'wx' });
    await mkdir(join(media, 'Shows'));
    await mkdir(join(media, 'Features'));
  }
  await prepareInstance(['--new', instance, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES', '--schema', schema], env);
  const container = firstData && { image: transferImage(), movies: media, movieTarget: '/films' };
  running = await migrationServer(t, mode === 'connect' ? await firstScanEnvironment(work, env) : env, firstData, 0, false, container);
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 360, height: 640 } });
  if (mode === 'later') await t.test('closing the administrator form discards unsubmitted credentials in the same profile', async () => {
    const abandoned = await context.newPage();
    abandoned.setDefaultTimeout(12000);
    const form = abandoned.locator('.connection-steps');
    const secret = randomUUID(), mutations = [];
    let disclosed = false;
    const observe = request => {
      const { pathname, searchParams } = new URL(request.url());
      if ([request.url(), request.postData(), JSON.stringify(request.headers())].some(text => text?.includes(secret))) disclosed = true;
      if (pathname === '/Startup/Import' && request.method() === 'POST' && request.postDataJSON().action === 'status') return;
      if (pathname === '/Startup/User' && searchParams.get('preview') !== 'true' ||
          request.method() === 'POST' && /^\/(?:Startup|Library|Users|System)\//.test(pathname)) mutations.push(pathname);
    };
    context.on('request', observe);
    try {
      await abandoned.goto(running.base);
      for (const name of ['Set up a new server', 'Continue', 'Set up libraries later'])
        await form.getByRole('button', { name, exact: true }).click();
      await form.getByLabel('Username', { exact: true }).fill('Unsubmitted');
      for (const name of ['New password', 'Repeat new password']) await form.getByLabel(name, { exact: true }).fill(secret);
      assert.equal(await abandoned.evaluate(value => JSON.stringify(sessionStorage).includes(value), secret), false);
      await abandoned.close();
      assert.ok(!JSON.stringify(await context.storageState({ indexedDB: true })).includes(secret));
      assert.deepEqual(mutations, []);
      assert.equal(disclosed, false);
    } finally { context.off('request', observe); }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const password = randomUUID();
  const steps = page.locator('.connection-steps');
  const button = name => steps.getByRole('button', { name, exact: true });
  const field = name => steps.getByLabel(name, { exact: true });
  const writes = [];
  page.on('request', req => { if (req.method() === 'POST') writes.push(new URL(req.url()).pathname); });
  await page.goto(running.base);
  await button('Set up a new server').click();
  await button('Continue').click();
  if (mode === 'conflict') {
    await button('Enter a folder path').click();
    await field('Library name').fill('Archive');
    await steps.getByRole('textbox', { name: 'Media folder', exact: true }).fill(join(media, 'Shows'));
    await steps.getByRole('switch', { name: 'Scan after adding' }).click();
    await button('Add library').click();
    await button('Set up administrator').click();
  } else await button(mode === 'later' ? 'Set up libraries later' : 'Add a library').click();
  if (mode === 'later') {
    assert.notEqual(await field('Username').inputValue(), 'Unsubmitted');
    for (const name of ['New password', 'Repeat new password']) assert.equal((await field(name).inputValue()).length, 0);
  }
  await field('Username').fill('Owner');
  await field('New password').fill(password);
  await field('Repeat new password').fill(password);
  if (mode === 'conflict') {
    const api = '/Library/VirtualFolders';
    const library = steps.getByRole('textbox', { name: 'Media folder', exact: true });
    // Another operator commits the same name and location as a TV library
    // before this client's write reaches the server. Drop the next read too.
    await page.route(url => url.pathname === api && url.searchParams.get('name') === 'Archive', async route => {
      const url = new URL(route.request().url());
      assert.equal(url.searchParams.get('collectionType'), 'movies');
      url.searchParams.set('collectionType', 'tvshows');
      const other = await page.request.post(url.href, { data: route.request().postDataJSON() });
      assert.ok(other.ok(), 'Concurrent writer returned ' + other.status());
      await page.route(url => url.pathname === api && !url.searchParams.has('name'),
        route => route.abort('connectionreset'), { times: 1 });
      await route.abort('connectionreset');
    }, { times: 1 });
    await button('Create administrator and finish').click();
    await button('Check saved changes').waitFor();
    assert.equal(await steps.locator('input[type=password]').count(), 0);
    assert.equal(await steps.getByRole('combobox').count(), 0);
    await setupScreen(page, 'library-check-saved');
    const submitted = writes.slice();
    await button('Check saved changes').click();
    await steps.getByText(/A library with that name already exists/).waitFor();
    assert.equal(await field('Library name').inputValue(), 'Archive');
    assert.equal(await library.inputValue(), join(media, 'Shows'));
    await steps.getByRole('button', { name: /Content type.*Movies/ }).waitFor();
    assert.equal(await steps.getByRole('switch', { name: 'Scan after adding' }).getAttribute('aria-checked'), 'false');
    await setupScreen(page, 'library-conflict');
    await field('Library name').fill('Films');
    await library.fill(join(media, 'Features'));
    await button('Continue').click();
    await button('Continue server setup').waitFor();
    assert.match(await steps.innerText(), /Archive\s+\+ Films/);
    await button('Continue server setup').click();
    await button('Keep the existing administrator and finish').waitFor();
    assert.deepEqual(writes, submitted);
    assert.equal(await steps.locator('input[type=password]').count(), 0);
    await button('Keep the existing administrator and finish').click();
    await steps.getByRole('heading', { name: 'Server setup complete' }).waitFor();
    assert.equal(writes.filter(path => path === '/Startup/User').length, 1);
    assert.equal(writes.filter(path => path === '/Startup/Configuration').length, 1);
    assert.equal(writes.filter(path => path === api).length, 2);
    assert.equal(writes.filter(path => path === '/Startup/Complete').length, 1);
    await button('Done').click();
    await page.getByLabel('Username', { exact: true }).fill('Owner');
    await page.getByLabel('Password', { exact: true }).fill(password);
    const [response] = await Promise.all([page.waitForResponse(item =>
      new URL(item.url()).pathname === '/Users/AuthenticateByName'), page.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const { AccessToken } = await response.json();
    const folders = await page.request.get(new URL(api, running.base).href, {
      headers: { Authorization: 'MediaBrowser Token="' + AccessToken + '"' },
    });
    assert.ok(folders.ok());
    const rows = await folders.json();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(({ Name, CollectionType, Locations }) => [Name, CollectionType, Locations]).sort(),
      [['Archive', 'tvshows', [join(media, 'Shows')]], ['Films', 'movies', [join(media, 'Features')]]]);
    return;
  }
  if (mode === 'later') {
    await button('Create administrator and finish').click();
    await steps.getByText(/Settings → Manage server → Media libraries/).waitFor();
    await setupScreen(page, 'libraries-later');
    await button('Done').click();
    const control = name => page.getByRole('button', { name, exact: true });
    const confirm = name => page.getByRole('alertdialog').getByRole('button', { name, exact: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByLabel('Username', { exact: true }).fill('Owner');
    await page.getByLabel('Password', { exact: true }).fill(password);
    await control('Sign in').click();
    await openServerManager(page);
    await control('Media libraries').click();
    await control('Connect a folder').waitFor();
    const create = page.getByRole('heading', { name: 'Add a library', exact: true });
    await create.waitFor();
    await page.getByText(/If your folder is missing, choose Connect a folder/).waitFor();
    assert.equal(await control('Scan all libraries').count(), 0);
    await setupScreen(page, 'empty-libraries', 'Media libraries');
    await control('Connect a folder').click();
    const missing = join(media, 'not-mounted');
    await page.getByLabel('Server folder', { exact: true }).fill(missing);
    await control('Check access and connect read-only').click();
    await confirm('Check access and connect read-only').click();
    await page.getByText(/Folder not found.*inside the container/).first().waitFor();
    assert.equal(await page.getByLabel('Server folder', { exact: true }).inputValue(), missing);
    await setupScreen(page, 'admin-missing-folder', 'Connect a folder');
    await page.getByLabel('Server folder', { exact: true }).fill(media);
    await control('Check access and connect read-only').click();
    await confirm('Check access and connect read-only').click();
    await create.waitFor();
    await page.getByLabel('Library name', { exact: true }).fill('After login');
    await control('Browse directories').click();
    await page.getByRole('button', { name: /^Open directory/ }).click();
    await page.getByRole('option', { name: media, exact: true }).click();
    await control('Use this directory').click();
    await control('Add library').click();
    await confirm('Add library').click();
    await control('After login').waitFor();
    await control('Library scans').waitFor();
    assert.equal(writes.filter(path => path === '/Storage/Management').length, 2);
    assert.equal(writes.filter(path => path === '/Library/VirtualFolders').length, 1);
    return;
  }
  const administrator = await submitAndRead(page, running.base, '/Users/AuthenticateByName',
    button('Create administrator and connect a folder'));
  await steps.getByRole('heading', { name: 'Connect a folder' }).waitFor();
  assert.ok(writes.indexOf('/Users/AuthenticateByName') > writes.indexOf('/Startup/Complete'));
  if (container) {
    const { startActualWebDav } = await server('tests/storage/helpers/actual-webdav.ts');
    const dav = await startActualWebDav({ evidenceDirectory: process.env.MM_SETUP_SCREENSHOTS });
    try {
      await verifyFirstStorage({ page, button, field, steps, writes, administrator, password, dav, container, base: running.base,
        async restart() {
          const port = Number(new URL(running.base).port);
          await running.close();
          running = undefined;
          running = await migrationServer(t, env, firstData, port, true, container);
          return running.base;
        } });
    } finally { await dav.stop(); }
    return;
  }
  await setupScreen(page, 'connect-folder');
  await button('Back to libraries').evaluate(button => {
    const header = button.closest('.library-page-head');
    if (!header || button.getBoundingClientRect().bottom > header.getBoundingClientRect().bottom)
      throw Error('The return action must remain visible in the shared dialog header');
  });
  const local = button('Local folder');
  await local.click();
  await button('Back to folder types').click();
  await local.click();
  await field('Server folder').fill(join(media, 'missing'));
  await button('Check access and connect read-only').click();
  await steps.getByText(/Folder not found.*inside the container/).waitFor();
  assert.equal(await field('Server folder').inputValue(), join(media, 'missing'));
  await setupScreen(page, 'local-folder');
  await field('Server folder').fill(media);
  await page.route(url => url.pathname === '/Storage/Management', async route => {
    assert.equal(route.request().method(), 'POST');
    const saved = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    assert.equal(saved.status(), 200);
    await route.abort('connectionreset');
  }, { times: 1 });
  await button('Check access and connect read-only').click();
  await steps.getByText(/The folder is empty/).waitFor();
  assert.equal(writes.filter(path => path === '/Storage/Management').length, 2,
    'One missing folder and one committed mount. A lost response must not repeat the write.');
  await setupScreen(page, 'empty-folder');
  await button('Use this folder').click();
  // Use Chromium's native format and exceed the server's default five-minute
  // minimum for saving a new position after playback stops.
  const file = 'Daybreak (2026).webm';
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=6',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '360', '-c:v', 'libvpx', '-deadline', 'realtime',
    '-cpu-used', '5', '-b:v', '128k', '-g', '12', '-c:a', 'libopus', join(media, file)]);
  const originalVideo = await readFile(join(media, file));
  await field('Library name').fill('Films');
  await button('Add library').click();
  await page.route(url => url.pathname === '/Library/VirtualFolders' && url.searchParams.get('name') === 'Films',
    async route => {
      const response = await route.fetch();
      assert.ok(response.ok());
      await page.route(url => url.pathname === '/Library/VirtualFolders' && !url.searchParams.has('name'),
        route => route.abort('connectionreset'), { times: 1 });
      await route.abort('connectionreset');
    }, { times: 1 });
  const hold = join(work, 'ffprobe.hold');
  await writeFile(hold, '', { flag: 'wx' });
  try {
    await button('Save changes').click();
    await button('Check saved changes').waitFor();
    assert.equal(writes.filter(path => path === '/Library/VirtualFolders').length, 1);
    const deadline = Date.now() + 15000;
    while (!(await readdir(work)).includes('ffprobe.started')) {
      assert.ok(Date.now() < deadline, 'The first library scan did not start probing the movie');
      await page.waitForTimeout(50);
    }
    const [inventoryResponse] = await Promise.all([
      page.waitForResponse(item => {
        const url = new URL(item.url());
        return url.pathname === '/Items' && url.searchParams.get('EnableTotalRecordCount') === 'true'
          && url.searchParams.has('ParentId');
      }),
      button('Check saved changes').click(),
    ]);
    assert.ok(inventoryResponse.ok());
    assert.equal(new URL(inventoryResponse.url()).searchParams.get('Filters'), 'IsNotFolder');
    await steps.getByRole('heading', { name: 'Server setup complete' }).waitFor();
    await steps.getByText(/Films · Scan status · Running/).waitFor();
    assert.equal(await steps.getByText(/Scan complete/).count(), 0);
    await setupScreen(page, 'first-library-scanning');
    await verifyBusyBackup(running.base, administrator.AccessToken);
  } finally { await rm(hold); }
  const found = steps.getByText(/Scan complete · Media found · 1/);
  for (let attempt = 0; attempt < 30 && !await found.count(); attempt++) {
    await page.waitForTimeout(500);
    const [checked] = await Promise.all([
      page.waitForResponse(item => new URL(item.url()).pathname === '/ScheduledTasks' && item.request().method() === 'GET'),
      button('Check scan status').click(),
    ]);
    assert.ok(checked.ok(), 'Scan status returned ' + checked.status());
    await steps.getByRole('heading', { name: 'Server setup complete' }).waitFor();
    if (attempt === 29 && !await found.count()) {
      await setupScreen(page, 'first-library-status');
      const scan = (await checked.json()).find(item => item.Key === 'RefreshLibrary');
      t.diagnostic(JSON.stringify({ state: scan?.State, last: scan?.LastExecutionResult?.Status }));
    }
  }
  assert.ok(await found.count(), await steps.innerText());
  await setupScreen(page, 'first-library-saved');
  await button('Continue to sign in').click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  assert.equal(writes.filter(path => path === '/Library/VirtualFolders').length, 1);
  assert.equal(writes.filter(path => path === '/Sessions/Logout').length, 1);
  await running.close();
  running = await migrationServer(t, env);
  const { base } = running;
  const response = await fetch(base + '/Users/AuthenticateByName', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Readback", Device="Browser", DeviceId="reopen", Version="1"' },
    body: JSON.stringify({ Username: 'Owner', Pw: password }) });
  assert.equal(response.status, 200);
  const { AccessToken, ServerId, User } = await response.json();
  const read = async path => (await fetch(base + path, { headers: { Authorization: 'MediaBrowser Token="' + AccessToken + '"' } })).json();
  assert.deepEqual((await read('/Library/VirtualFolders')).find(row => row.Name === 'Films')?.Locations, [media]);
  const mounts = (await read('/Storage/Management')).mounts.filter(row => row.purpose === 'library');
  assert.equal(mounts.length, 1);
  assert.deepEqual(mounts[0].writes, []);
  const movies = '/Items?Recursive=true&IncludeItemTypes=Movie&Fields=Path';
  const reopened = (await read(movies)).Items;
  const movie = reopened.find(row => row.Path === join(media, file));
  if (!movie?.Id) {
    const items = (await read('/Items?Recursive=true&Fields=Path')).Items;
    const scan = (await read('/ScheduledTasks')).find(task => task.Key === 'RefreshLibrary');
    assert.fail(JSON.stringify({ state: scan?.State, last: scan?.LastExecutionResult?.Status,
      items: items.map(({ Type, Name, Path }) => ({ Type, Name, Path })) }));
  }
  const progress = '/UserItems/' + movie.Id + '/UserData';
  const savedTicks = 120 * 10_000_000;
  const mark = await fetch(base + progress, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Token="' + AccessToken + '"' },
    body: JSON.stringify({ PlaybackPositionTicks: savedTicks, Played: false }) });
  assert.equal(mark.status, 200);
  assert.equal((await read(progress)).PlaybackPositionTicks, savedTicks);
  // Keep the archive the administrator can actually find after creating
  // it. Do not feed the restore test a separately prepared backup.
  const creator = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 640 } });
  creator.setDefaultTimeout(20000);
  const press = name => creator.getByRole('button', { name, exact: true }).click();
  await creator.goto(base);
  await creator.getByLabel('Username', { exact: true }).fill('Owner');
  await creator.getByLabel('Password', { exact: true }).fill(password);
  await press('Sign in');
  await openServerManager(creator);
  await press('Settings section Server settings');
  await creator.getByRole('option', { name: 'Create a backup' }).click();
  await creator.setViewportSize({ width: 1280, height: 800 });
  for (const name of ['Metadata', 'Subtitles', 'Timeline previews'])
    await creator.getByRole('switch', { name, exact: true }).click();
  await press('Create backup');
  const [archive] = await Promise.all([
    creator.waitForResponse(response => new URL(response.url()).pathname === '/Backup/Create'),
    creator.getByRole('alertdialog').getByRole('button', { name: 'Create backup', exact: true }).click(),
  ]);
  assert.equal(archive.status(), 200);
  const { Path, Options } = await archive.json();
  assert.deepEqual(Options, { Database: true, Metadata: true, Subtitles: true, Trickplay: true });
  await creator.getByText('Backup created.', { exact: true }).waitFor();
  const archiveName = Path.split('/').pop();
  assert.match(archiveName, /\.zip$/);
  await creator.locator('.schema-status-card').filter({ hasText: 'data/data/backups/' + archiveName }).waitFor();
  await creator.getByText('On the same volume.', { exact: false }).waitFor();
  await setupScreen(creator, 'offsite-copy', 'Save the backup off this server');
  await creator.setViewportSize({ width: 360, height: 640 });
  await press('Settings section Create a backup');
  await creator.getByRole('option', { name: 'Copy a backup', exact: true }).click();
  const kept = join(offsite, archiveName);
  const original = await readFile(join(instance, 'data/data/backups', archiveName));
  const sha256 = createHash('sha256').update(original).digest('hex');
  const copyRequests = [];
  creator.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === base && url.pathname === '/Backup/Export' &&
        (request.method() === 'POST' || url.searchParams.has('ArchiveFileName'))) {
      copyRequests.push({ method: request.method(), tag: request.headers()['if-match'],
        archive: request.method() === 'POST' ? request.postDataJSON().ArchiveFileName : url.searchParams.get('ArchiveFileName') });
    }
  });
  for (const repeat of [false, true]) {
    await press('Copy and verify');
    const dialog = creator.getByRole('alertdialog');
    const confirmation = await dialog.innerText();
    for (const item of [offsite, archiveName, 'On the same volume.', 'Database', 'Timeline previews'])
      assert.ok(confirmation.includes(item), confirmation);
    if (!repeat) await setupScreen(creator, 'offsite-confirm', 'Review the selected archive and destination');
    const approve = dialog.getByRole('button', { name: 'Copy and verify', exact: true });
    const receipt = { ArchiveFileName: archiveName, Bytes: String(original.length), Sha256: sha256, AlreadyPresent: repeat };
    if (!repeat) {
      assert.deepEqual(await submitAndRead(creator, base, '/Backup/Export', approve), receipt);
    } else {
      // Lose the response after the real server has verified the existing ZIP.
      // The next request must only read the two files under the original review.
      const endpoint = url => url.origin === base && url.pathname === '/Backup/Export';
      const observed = [];
      const interrupt = async route => {
        const request = route.request();
        if (request.method() !== 'POST' && !new URL(request.url()).searchParams.has('ArchiveFileName')) return route.fallback();
        const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
        try {
          observed.push({ status: response.status(), receipt: await response.json() });
          if (request.method() === 'POST') await route.abort('connectionreset');
          else await route.fulfill({ response });
        } finally { await response.dispose(); }
      };
      await creator.route(endpoint, interrupt);
      try {
        await approve.click();
        await creator.getByText('Existing copy verified.', { exact: true }).waitFor();
      } finally { await creator.unroute(endpoint, interrupt); }
      assert.deepEqual(observed, [{ status: 200, receipt }, { status: 200, receipt }]);
    }
    await creator.getByText(repeat ? 'Existing copy verified.' : 'Backup copied and verified.', { exact: true }).waitFor();
    // The result arrives before the refreshed form replaces the previous
    // receipt. Wait for the new form to accept input before inspecting it.
    await dialog.waitFor({ state: 'hidden' });
    await creator.getByRole('button', { name: 'Copy and verify', exact: true }).and(creator.locator('button:enabled')).waitFor();
    const verified = creator.locator('.schema-status-card').filter({ hasText: sha256 });
    await verified.waitFor();
    assert.ok((await verified.innerText()).includes(archiveName));
    await verified.evaluate(card => card.scrollIntoView({ block: 'center', behavior: 'instant' }));
    if (!repeat) await setupScreen(creator, 'offsite-receipt', 'Verify the saved archive on the destination');
    assert.deepEqual(await readdir(offsite), [archiveName]);
    assert.deepEqual(await readFile(kept), original);
  }
  const tag = copyRequests[0].tag;
  assert.match(tag, /^"[0-9a-f]{64}"$/);
  assert.deepEqual(copyRequests, ['POST', 'POST', 'GET'].map(method => ({ method, tag, archive: archiveName })));
  await creator.close();
  const managed = join(work, 'replacement');
  await mkdir(managed);
  await running.close();
  // A reinstall loses both the old data directory and its database. First
  // keep the media disk in place, then restore the very same ZIP elsewhere.
  await rename(instance, join(work, 'offline'));
  await dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: env.MEDIAMANAGER_POSTGRES, schema }));
  schemas.splice(schemas.indexOf(schema), 1);
  await t.test('reinstall with the original media disk and resume playback after a cold start', async () => {
    const home = join(work, 'reinstall');
    const fresh = 'setup_' + randomUUID().replaceAll('-', '').slice(0, 20);
    const system = { ...env, MEDIAMANAGER_INSTANCE: join(home, 'blank'), MEDIAMANAGER_POSTGRES_SCHEMA: fresh };
    await mkdir(home);
    await copyFile(kept, join(home, 'restore.zip'));
    await prepareInstance(['--new', system.MEDIAMANAGER_INSTANCE, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES', '--schema', fresh], system);
    schemas.push(fresh);
    let server = await migrationServer(t, system, home);
    const tab = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 640 } });
    tab.setDefaultTimeout(20000);
    try {
      const current = async () => JSON.parse(await readFile(join(home, 'current.json'), 'utf8'));
      const { base } = server;
      const choose = name => tab.getByRole('button', { name, exact: true });
      await tab.goto(base);
      await choose('Restore from a backup').click();
      await choose('Check backup').click();
      await choose('Restore to a new instance').waitFor();
      assert.ok((await tab.locator('.connection-steps').innerText()).includes(media));
      assert.equal((await current()).postgresSchema, fresh);
      await setupScreen(tab, 'same-disk-review');
      await choose('Restore to a new instance').click();
      await choose('Switch and sign in').waitFor({ timeout: 75000 });
      const step = tab.locator('.connection-steps');
      assert.match(await step.innerText(), /Before switching back, save changes/);
      await setupScreen(tab, 'same-disk-switch');
      await step.locator('details summary').click();
      const settings = await step.innerText();
      assert.match(settings, /Previous server settings.*MEDIAMANAGER_TARGET.*database and artwork.*not merged/s);
      await step.locator('details summary').click();
      await choose('Switch and sign in').click();
      await choose('Sign in').waitFor({ timeout: 40000 });
      const target = await current();
      assert.match(target.postgresSchema, /^media_[a-f0-9]{32}$/);
      schemas.push(target.postgresSchema);
      assert.equal((await (await fetch(base + '/System/Info/Public')).json()).Id, ServerId);
      const played = await resumeMovie(browser, base, password, User, movie, savedTicks, 'same-disk');
      assert.ok(played > savedTicks);
      const previous = (await readdir(home)).filter(file => /^previous-[a-f0-9-]+\.json$/.test(file));
      assert.equal(previous.length, 1);
      const selector = join(home, previous[0]);
      assert.ok(settings.includes(selector));
      const old = await readFile(selector, 'utf8');
      assert.equal(JSON.parse(old).postgresSchema, fresh);
      assert.ok(!old.includes(env.MEDIAMANAGER_POSTGRES));
      const blankId = server.info.Id;
      assert.notEqual(blankId, ServerId);
      const active = await readFile(join(home, 'current.json'), 'utf8');
      // Temporarily select the previous installation without replacing
      // the managed default or exposing the new library on the old server.
      await server.close();
      server = await migrationServer(t, { ...system, MEDIAMANAGER_TARGET: selector }, home, Number(new URL(base).port), true);
      assert.equal(server.info.Id, blankId);
      assert.equal(server.info.StartupWizardCompleted, false);
      await server.close();
      assert.equal(await readFile(selector, 'utf8'), old);
      assert.equal(await readFile(join(home, 'current.json'), 'utf8'), active);
      server = await migrationServer(t, system, home, Number(new URL(base).port), true);
      assert.equal(server.info.Id, ServerId);
      await resumeMovie(browser, base, password, User, movie, played, 'same-disk-reopened', { play: false });
    } finally { await tab.close(); await server.close(); }
  });
  const newMedia = join(work, 'new-disk');
  await rename(media, newMedia);
  const initial = 'setup_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const next = { ...env, MEDIAMANAGER_INSTANCE: join(managed, 'blank'), MEDIAMANAGER_POSTGRES_SCHEMA: initial,
    MEDIAMANAGER_MIGRATION_WORKSPACE: managed };
  await prepareInstance(['--new', next.MEDIAMANAGER_INSTANCE, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES', '--schema', initial], next);
  schemas.push(initial);
  running = await migrationServer(t, next, managed);
  assert.notEqual(running.info.Id, ServerId);
  const selected = async () => JSON.parse(await readFile(join(managed, 'current.json'), 'utf8'));
  const url = running.base;
  const attempts = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/Startup/Import' && request.method() === 'POST')
      attempts.push(request.postDataJSON().action);
  });
  for (const cancel of [true, false]) {
    await page.goto(url);
    await button('Restore from a backup').click();
    if (cancel) {
      await setupScreen(page, 'reinstall');
      await button('Check backup').click();
      await steps.getByText(/Backup not found/).waitFor();
      const expected = join(managed, 'restore.zip');
      assert.ok((await steps.innerText()).includes(expected));
      assert.deepEqual(attempts, ['status', 'review']);
      assert.equal((await selected()).postgresSchema, initial);
      await setupScreen(page, 'backup-missing');
      // Repackage the real archive with one incompatible input at a time.
      // The untouched verified copy must still work on the same setup page.
      const { withBackupArchive, writeBackupArchive } = await server('src/system/backup-archive.js');
      const { storageDefinitionKey } = await server('src/system/backup-files.js');
      const { saveProxy } = await server('src/playback/stream-proxy.js');
      const secret = randomUUID();
      const profile = await saveProxy(join(work, 'old-storage'), 'archive', 'https://proxy.invalid/', { signingSecret: secret });
      for (const [problem, message, override] of [
        ['backup-newer', 'Update MediaManager before restoring this backup.', { ServerVersion: '999.0.0' }],
        ['backup-engine', 'This backup format is unsupported.', { BackupEngineVersion: '99.0.0' }],
        ['backup-invalid', 'Cannot verify this backup.', null],
        ['backup-database', 'Choose a MediaManager backup that includes the database.', { Options: { ...Options, Database: false } }],
        ['backup-key', 'Storage credentials need the original private key file on the server.', {}],
      ]) {
        const stage = await mkdtemp(join(work, 'review-'));
        if (!override) await writeFile(expected, original.subarray(0, 64), { flag: 'wx' });
        else await withBackupArchive(kept, async source => {
          const manifest = { ...source.json('manifest.json'), ...override };
          const { files, ...descriptor } = source.json('mediamanager.json');
          await writeBackupArchive(expected, stage, manifest, descriptor, async save => {
            for (const { key, size, mode, mtimeMs, modified, storageBinding } of files) {
              if (!manifest.Options.Database && key.startsWith('Database/')) continue;
              const addConnection = problem === 'backup-key' && key === storageDefinitionKey;
              const payload = addConnection ? [Buffer.from(JSON.stringify({ ...source.json(key), streamProxies: [profile] }))]
                : source.stream(source.directory.get(key));
              const bytes = await save(key, payload, { mode, mtimeMs, modified, storageBinding });
              if (!addConnection) assert.equal(bytes, size);
            }
          });
        });
        const before = attempts.length;
        const refused = await submitAndRead(page, url, '/Startup/Import', button('Check backup'), 'review');
        assert.deepEqual(refused, { problem });
        await steps.getByText(message, { exact: false }).waitFor();
        const feedback = await steps.innerText();
        assert.ok(feedback.includes(expected));
        assert.ok(!feedback.includes(secret) && !feedback.includes(profile.credentials.signingSecret));
        if (problem === 'backup-key') assert.ok(feedback.includes('MEDIAMANAGER_RECOVERY_KEY'));
        assert.equal(await button('Restore to a new instance').count(), 0);
        assert.deepEqual(attempts.slice(before), ['status', 'review']);
        assert.equal((await selected()).postgresSchema, initial);
        assert.equal((await (await fetch(url + '/System/Info/Public')).json()).Id, running.info.Id);
        assert.ok(!(await readdir(managed)).some(name => name.startsWith('restored-') || name.startsWith('.restore-')));
        await setupScreen(page, problem);
        await rename(expected, join(stage, 'rejected.zip'));
      }
      assert.deepEqual(await readFile(kept), original);
      await copyFile(kept, expected);
    }
    await button('Check backup').click();
    await steps.getByRole('heading', { name: 'Media folders' }).waitFor();
    assert.equal(await field('Server folder').inputValue(), media);
    assert.equal(await button('Restore to a new instance').count(), 0);
    if (cancel) await setupScreen(page, 'recovery-missing');
    await field('Server folder').fill(newMedia);
    await button('Review').click();
    await button('Restore to a new instance').waitFor();
    assert.ok((await steps.innerText()).includes(newMedia));
    assert.ok((await steps.innerText()).includes('Database'));
    assert.equal((await selected()).postgresSchema, initial);
    if (cancel) {
      await setupScreen(page, 'recovery-review');
      await button('Keep the current server').click();
      await steps.getByText('The current server is unchanged.').waitFor();
      assert.deepEqual(attempts, [...Array(7).fill(['status', 'review']).flat(), 'folders', 'cancel']);
    }
  }
  await button('Restore to a new instance').click();
  await button('Switch and sign in').waitFor({ timeout: 75000 });
  const resumeFile = join(next.MEDIAMANAGER_INSTANCE, 'setup-resume.json');
  const readCode = async () => JSON.parse(await readFile(resumeFile, 'utf8')).code;
  const code = await readCode();
  await page.goto('about:blank');
  await running.close();
  running = await migrationServer(t, next, managed, Number(new URL(url).port), true);
  await page.goto(url);
  await button('Restore from a backup').click();
  await button('Check backup').click();
  await field('Resume code').fill(randomUUID());
  await button('Check result').click();
  await steps.getByText(/This code is incorrect/).waitFor();
  assert.equal(await field('Resume code').inputValue(), '');
  await setupScreen(page, 'resume-setup');
  await field('Resume code').fill(code);
  await button('Check result').click();
  await button('Switch and sign in').waitFor();
  assert.ok((await readCode()) !== code);
  await setupScreen(page, 'recovery-switch');
  assert.equal((await selected()).postgresSchema, initial);
  assert.match(await steps.innerText(), /account and password from the backup/);
  // Lose the response after the real switch commits. A proxy redirects the
  // first probe to another port, then serves that installation at the old URL.
  const otherSchema = 'setup_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const other = { ...env, MEDIAMANAGER_INSTANCE: join(work, 'other'), MEDIAMANAGER_POSTGRES_SCHEMA: otherSchema };
  await prepareInstance(['--new', other.MEDIAMANAGER_INSTANCE, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES', '--schema', otherSchema], other);
  schemas.push(otherSchema);
  const unrelated = await migrationServer(t, other);
  const login = page.getByRole('button', { name: 'Sign in', exact: true });
  let probes = 0, forwarded = 0;
  const observeDestination = request => {
    if (new URL(request.url()).origin === unrelated.base) forwarded++;
  };
  page.on('request', observeDestination);
  try {
    assert.notEqual(unrelated.info.Id, running.info.Id);
    assert.notEqual(unrelated.info.Id, ServerId);
    const sent = writes.length;
    await page.route(address => address.pathname === '/Startup/Import', async route => {
      assert.equal(route.request().postDataJSON().action, 'activate');
      const response = await route.fetch();
      assert.ok(response.ok());
      assert.equal((await response.json()).state, 'switching');
      await route.abort('connectionreset');
    }, { times: 1 });
    await page.route(address => address.pathname === '/System/Info/Public', async route => {
      assert.equal(route.request().url(), url + '/System/Info/Public');
      assert.equal(route.request().method(), 'GET');
      assert.equal(route.request().postData(), null);
      assert.doesNotMatch(route.request().headers().authorization ?? '', /\bToken\s*=/i);
      if (++probes === 1) return route.fulfill({ status: 307, headers: {
        Location: unrelated.base + '/relocated/System/Info/Public', 'Cache-Control': 'no-store',
      } });
      const response = await route.fetch({ url: unrelated.base + '/System/Info/Public' });
      assert.equal((await response.json()).Id, unrelated.info.Id);
      await route.fulfill({ response });
    }, { times: 2 });
    await button('Switch and sign in').click();
    await steps.getByText(/Do not enter your password/).waitFor();
    assert.equal(probes, 2);
    assert.equal(forwarded, 0, 'A migration probe must not follow the redirect to another origin');
    const warning = await steps.innerText();
    assert.ok(warning.includes(ServerId));
    assert.match(warning, /save changes made since the switch/);
    assert.doesNotMatch(warning, /sign in with the account and password/);
    assert.equal(await login.count(), 0);
    assert.deepEqual(writes.slice(sent), ['/Startup/Import']);
    assert.ok(await button('Check progress').evaluate(node => {
      const box = node.getBoundingClientRect(), body = node.closest('.connection-body').getBoundingClientRect();
      return box.top >= Math.max(0, body.top) && box.bottom <= Math.min(innerHeight, body.bottom);
    }), 'The retry action must be fully visible before scrolling');
    await setupScreen(page, 'recovery-wrong-server');
    await steps.locator('details summary').click();
    assert.match(await steps.innerText(), /Previous server settings.*previous-.*\.json.*MEDIAMANAGER_TARGET.*not merged/s);
    await steps.locator('details summary').click();
  } finally {
    page.off('request', observeDestination);
    await unrelated.close();
  }
  await button('Check progress').click();
  await login.waitFor({ timeout: 40000 });
  const target = await selected();
  await assert.rejects(readFile(resumeFile), { code: 'ENOENT' });
  assert.match(target.postgresSchema, /^media_[a-f0-9]{32}$/);
  schemas.push(target.postgresSchema);
  assert.equal(attempts.filter(action => action === 'execute').length, 1);
  assert.equal(attempts.filter(action => action === 'activate').length, 1);
  assert.equal((await (await fetch(url + '/System/Info/Public')).json()).Id, ServerId);
  assert.equal(await page.getByLabel('Password', { exact: true }).inputValue(), '');
  await page.getByLabel('Username', { exact: true }).fill('Owner');
  await page.getByLabel('Password', { exact: true }).fill(password);
  const [signin] = await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === '/Users/AuthenticateByName'),
    login.click()]);
  assert.equal(signin.status(), 200);
  const restored = await signin.json();
  assert.equal(restored.User.Id, User.Id);
  const restoredFolders = await fetch(url + '/Library/VirtualFolders', { headers: { Authorization: 'MediaBrowser Token="' + restored.AccessToken + '"' } });
  assert.deepEqual((await restoredFolders.json()).find(row => row.Name === 'Films')?.Locations, [media]);
  const ownerHeaders = { Authorization: 'MediaBrowser Token="' + restored.AccessToken + '"' };
  const after = await (await fetch(url + movies, { headers: ownerHeaders })).json();
  assert.equal(after.Items.find(row => row.Id === movie.Id)?.Path, join(media, file));
  const restoredPosition = async () => (await (await fetch(url + progress, { headers: ownerHeaders })).json()).PlaybackPositionTicks;
  assert.equal(await restoredPosition(), savedTicks);
  const stream = await fetch(url + '/Videos/' + movie.Id + '/stream?Static=true', { headers: ownerHeaders });
  assert.equal(stream.status, 200);
  assert.deepEqual(Buffer.from(await stream.arrayBuffer()), originalVideo);
  assert.equal((await selected()).instancePath, target.instancePath);
  const afterMove = await resumeMovie(browser, url, password, User, movie, savedTicks, 'new-disk');
  // The next snapshot must carry the position just written by the player.
  await openServerManager(page);
  const control = name => page.getByRole('button', { name, exact: true });
  await control('Settings section Server settings').click();
  await page.getByRole('option', { name: 'Create a backup' }).click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await control('Create backup').waitFor();
  await page.getByText(/Include the database. Copy the ZIP/).waitFor();
  assert.match(await page.locator('.admin-panel').innerText(), /data\/data\/backups\//);
  await setupScreen(page, 'create-backup', 'Create a backup');
  await control('Create backup').click();
  const confirm = name => page.getByRole('alertdialog').getByRole('button', { name, exact: true });
  await confirm('Create backup').click();
  await page.getByText('Backup created.', { exact: true }).waitFor({ timeout: 30000 });
  await control('Restore a backup').click();
  await page.locator('.schema-status-card').filter({ hasText: 'Archive details' }).waitFor();
  await setupScreen(page, 'backup-scope', 'Restore a backup');
  await control('Restore backup').click();
  await confirm('Cancel').click();
  assert.equal(writes.includes('/Backup/Restore'), false);
  const headers = { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Token="' + restored.AccessToken + '"' };
  const accounts = async () => (await (await fetch(url + '/Users', { headers })).json()).map(row => row.Name);
  const added = await fetch(url + '/Users/New', { method: 'POST', headers, body: JSON.stringify({ Name: 'After snapshot' }) });
  assert.ok(added.ok);
  assert.ok((await accounts()).includes('After snapshot'));
  await control('Restore backup').click();
  await confirm('Restore backup').waitFor();
  const review = page.getByRole('alertdialog');
  assert.match(await review.innerText(), /\.zip/);
  assert.match(await review.innerText(), /Database/);
  assert.doesNotMatch(await review.innerText(), /Subtitles|Timeline previews/);
  await setupScreen(page, 'backup-confirm', 'Restore backup');
  let operation, correlation, readbacks = 0;
  await page.route(address => address.pathname === '/Backup/Restore', async route => {
    correlation = route.request().postDataJSON().MediaManagerRequestId;
    assert.match(correlation, /^[0-9a-f]{32}$/);
    const response = await route.fetch();
    assert.equal(response.status(), 204);
    operation = response.headers()['x-mediamanager-restore'];
    assert.ok(operation);
    await route.abort('connectionreset');
  }, { times: 1 });
  await page.route(address => address.pathname === '/Backup/Restore/Status', async route => {
    assert.equal(route.request().method(), 'GET');
    if (++readbacks === 1) await route.abort('connectionrefused');
    else await route.continue();
  });
  await confirm('Restore backup').click();
  await page.getByText('Restore complete. The server restarted and confirmed the restored data.', { exact: true })
    .waitFor({ timeout: 95000 });
  assert.equal(writes.filter(path => path === '/Backup/Restore').length, 1);
  assert.ok(readbacks >= 2);
  const committed = await (await fetch(url + '/Backup/Restore/Status', { headers })).json();
  assert.equal(committed.ServerId, ServerId);
  assert.equal(committed.LastCommitted, operation);
  assert.equal(committed.LastRequestId, correlation);
  assert.deepEqual(await accounts(), ['Owner']);
  assert.equal((await selected()).instancePath, target.instancePath);
  await setupScreen(page, 'backup-restored', 'Restore complete');
  await control('Back to library').click();
  assert.equal(await restoredPosition(), afterMove);
  const resumed = await resumeMovie(browser, url, password, User, movie, afterMove, 'in-place');
  await running.close();
  running = await migrationServer(t, next, managed, Number(new URL(url).port), true);
  assert.equal(running.info.Id, ServerId);
  await resumeMovie(browser, url, password, User, movie, resumed, 'new-disk-reopened', { play: false });
}

test('production setup from the client survives a stopped database export and a second verified import', {
  timeout: 300000,
}, async t => {
  const cwd = process.env.MEDIAMANAGER_SERVER_ROOT;
  assert.ok(cwd && process.env.MEDIAMANAGER_TEST_POSTGRES);
  const server = file => import(pathToFileURL(resolve(cwd, file)).href);
  const { startProductionInstance } = await server('src/main.js');
  const { PostgresDatabase } = await server('src/database/postgres.js');
  const { dropPostgresTestDatabase } = await server('tests/database/postgres-fixture.ts');
  const work = await realpath(await mkdtemp(join(tmpdir(), 'mm setup-')));
  const root = join(work, 'media'), movies = join(work, 'Movies'), storage = join(work, 'storage.json');
  const database = join(root, 'data/data/jellyfin.db'), returned = join(work, 'returned.db');
  const environment = { ...process.env, MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES,
    MEDIAMANAGER_STORAGE: storage, MEDIAMANAGER_INSTANCE: root };
  delete environment.MEDIAMANAGER_TARGET;
  const schemas = [];
  t.after(async () => {
    for (const schema of schemas) {
      const owner = await PostgresDatabase.open({ connectionString: environment.MEDIAMANAGER_POSTGRES, schema });
      await dropPostgresTestDatabase(owner);
    }
    await rm(work, { recursive: true, force: true });
  });
  const storagePlan = JSON.parse(guide.steps.storage.example);
  await mkdir(movies);
  const films = join(movies, 'Features'), extras = join(movies, 'Classics'), series = join(movies, 'Series');
  for (const folder of [films, extras, series]) await mkdir(folder);
  await writeFile(join(movies, 'archive.txt'), 'mounted');
  storagePlan.instances[0].config.root = movies;
  Object.assign(storagePlan.prefixes[0], { identityRoot: movies, style: 'posix', caseSensitive: true });
  await writeFile(storage, JSON.stringify(storagePlan), { flag: 'wx' });
  const schema = () => 'setup_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const first = schema(), second = schema();
  const film = join(films, 'Blue Lake (2026).webm'), subtitle = join(films, 'Blue Lake (2026).en.srt');
  const ticks = 150 * 10_000_000;
  const episodeTicks = 80 * 10_000_000;
  let savedMovie, played, episode, episodeStop, nativeEdits;
  // Match examples against an allowlist, then run fixed npm tasks without a shell.
  function transfer(id, task, args, name) {
    const pg = ['--postgres-url-env', 'MEDIAMANAGER_POSTGRES', '--schema', 'media'];
    assert.equal(guide.steps[id].example, ['npm', 'run', task, '--', ...args, ...pg].join(' '));
    const paths = new Map([['D:/exchange/media', root], ['D:/exchange/returned.db', returned]]);
    const use = args.map(value => paths.get(value) ?? value);
    pg[3] = name;
    const result = JSON.parse(execFileSync('npm', ['--silent', 'run', task, '--', ...use, ...pg],
      { cwd, env: environment, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
    assert.equal(result.verified, true);
    assert.equal(result.schema, name);
    if (task === 'instance:prepare') {
      schemas.push(name);
      assert.equal(result.instancePath, root);
    }
    return result;
  }
  const seed = transfer('create', 'instance:prepare', ['--new', 'D:/exchange/media', '--port', '8096'], first);
  // Limit the ephemeral test listener to the runner, leaving all storage and setup state intact.
  const network = join(root, 'config/network.xml');
  const xml = await readFile(network, 'utf8');
  assert.match(xml, /<EnableRemoteAccess>false<\/EnableRemoteAccess>/);
  await writeFile(network, xml.replace('8096', '0').replace('</NetworkConfiguration>',
    '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>'));
  const web = await createPlayerServer();
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  t.after(() => { web.closeAllConnections(); return new Promise(resolve => web.close(resolve)); });
  const player = 'http://127.0.0.1:' + web.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = 'Operator', password = randomUUID();
  let userId;
  const history = privateWatchHistory(t.signal);
  async function visit(name, setup) {
    const runtime = await startProductionInstance({ environment: { ...environment, MEDIAMANAGER_POSTGRES_SCHEMA: name,
      MEDIAMANAGER_WEB_DIR: resolve('apps/web/dist') } });
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 640 } });
    const errors = [], writes = [];
    page.on('pageerror', value => errors.push(value.name));
    page.on('request', request => {
      if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
    });
    page.setDefaultTimeout(15000);
    try {
      const base = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(row => row.scheme === 'http').port;
      const response = await page.goto(base + '/');
      assert.equal(page.url(), base + '/web/');
      assert.equal(response.status(), 200);
      assert.equal(response.headers()['cross-origin-opener-policy'], 'same-origin');
      assert.equal(await page.evaluate(() => crossOriginIsolated), true);
      const url = base;
      const button = name => page.getByRole('button', { name, exact: true });
      const field = name => page.getByLabel(name, { exact: true });
      if (setup) {
        await button('Set up a new server').waitFor();
        assert.equal(await button('Import from Jellyfin').count(), 1);
        assert.equal(await button('Import from Emby').count(), 1);
        assert.equal(await field('Username').count(), 0);
        await button('Set up a new server').click();
        await field('Server name').fill('Studio');
        await button('Continue').click();
        const steps = page.locator('.connection-steps');
        await button('Browse server folders').click();
        await steps.getByText(movies, { exact: true }).waitFor();
        await button(movies).click();
        await steps.getByText('Use this folder', { exact: true }).waitFor();
        await setupScreen(page, 'library-folders');
        await button('Use this folder').click();
        await field('Library name').fill('Archive');
        await steps.getByRole('textbox', { name: 'Media folder', exact: true }).fill(films);
        await steps.getByRole('switch', { name: 'Scan after adding' }).click();
        await setupScreen(page, 'library-details');
        await button('Add library').click();
        await steps.getByRole('heading', { name: 'Media libraries' }).waitFor();
        await setupScreen(page, 'library-added');
        await button('Enter a folder path').click();
        await field('Library name').fill('Television');
        await steps.getByRole('button', { name: /Content type.*Movies/ }).click();
        await page.getByRole('option', { name: 'Shows', exact: true }).click();
        await steps.getByRole('textbox', { name: 'Media folder', exact: true }).fill(series);
        await steps.getByRole('switch', { name: 'Scan after adding' }).click();
        await button('Add library').click();
        await button('Edit or remove a library').click();
        await button('Archive').click();
        assert.equal(await field('Library name').inputValue(), 'Archive');
        await field('Add folder').fill(join(movies, 'missing'));
        await button('Continue').click();
        await steps.getByText(/The server cannot read this folder/).waitFor();
        assert.equal(await field('Library name').inputValue(), 'Archive');
        await setupScreen(page, 'library-inaccessible');
        await field('Add folder').fill(extras);
        await button('Continue').click();
        await button('Set up administrator').waitFor();
        const draftRows = steps.locator('.connection-summary [data-kind=fact]');
        assert.deepEqual(await draftRows.locator('bdi').allTextContents(), ['+ Archive', '+ Television']);
        assert.deepEqual(await draftRows.locator('span').allTextContents(), ['Movies', 'Shows']);
        assert.ok(!(await steps.innerText()).includes(movies));
        await setupScreen(page, 'library-drafts');
        const folders = steps.locator('.connection-details summary');
        await folders.click();
        const paths = await steps.locator('.connection-details p').innerText();
        for (const path of [films, extras, series]) assert.ok(paths.includes(path));
        await folders.click();
        await button('Set up administrator').click();
        await steps.getByRole('heading', { name: 'Set up administrator' }).waitFor();
        for (const [name, width, height] of [['administrator-review-desktop', 1280, 800], ['administrator-review', 360, 640]]) {
          await page.setViewportSize({ width, height });
          await setupScreen(page, name);
          assert.ok(await steps.evaluate(node => {
            const body = node.querySelector('.connection-body').getBoundingClientRect();
            const controls = node.querySelectorAll('input, .connection-details summary, .login-actions .primary');
            return !node.querySelector('[aria-current=step]') && node.querySelectorAll('h2, h3').length === 1 &&
              controls.length === 5 && Array.from(controls).every(control => {
                const rect = control.getBoundingClientRect();
                return rect.top >= body.top - 1 && rect.bottom <= Math.min(body.bottom, innerHeight) + 1 &&
                  rect.left >= body.left - 1 && rect.right <= body.right + 1;
              });
          }), 'Account fields, details and finish are visible together at ' + width);
        }
        assert.match(await steps.innerText(), /Archive · Television/);
        assert.ok(!(await steps.innerText()).includes(movies));
        const details = steps.locator('.connection-details summary');
        await details.click();
        const rows = await steps.locator('.connection-details p').innerText();
        for (const path of [films, extras, movies]) assert.ok(rows.includes(path));
        await details.click();
        assert.deepEqual(writes.filter(path => path.startsWith('/Startup/') || path.startsWith('/Library/')), []);
        await field('Username').fill(owner);
        await field('New password').fill(password);
        await field('Repeat new password').fill(password);
        // Lose only the response after the real server commits the first
        // library. The second library is still a draft at this point.
        await page.route(url => url.pathname === '/Library/VirtualFolders' && url.searchParams.get('name') === 'Archive',
          async route => {
            const response = await route.fetch();
            assert.ok(response.ok());
            await route.abort('connectionreset');
          }, { times: 1 });
        await button('Create administrator and finish').click();
        await button('Continue server setup').waitFor();
        assert.match(await steps.innerText(), /Archive\s+\+ Television/);
        await setupScreen(page, 'interrupted-setup');
        await button('Continue server setup').click();
        await button('Keep the existing administrator and finish').waitFor();
        assert.equal(await field('New password').count(), 0);
        // Lose the second committed write as well. A fresh page can only
        // rely on server state and must not claim or recreate either library.
        await page.route(url => url.pathname === '/Library/VirtualFolders' && url.searchParams.get('name') === 'Television',
          async route => {
            const response = await route.fetch();
            assert.ok(response.ok());
            await route.abort('connectionreset');
          }, { times: 1 });
        await button('Keep the existing administrator and finish').click();
        await button('Continue server setup').waitFor();
        assert.doesNotMatch(await steps.innerText(), /\+ (Archive|Television)/);
        await page.reload();
        await steps.getByRole('heading', { name: 'Continue server setup' }).waitFor();
        assert.equal(await button('Import from Jellyfin').count(), 0);
        assert.equal(await button('Import from Emby').count(), 0);
        assert.equal(await button('Restore from a backup').count(), 0);
        assert.equal(await field('Server name').inputValue(), 'Studio');
        await button('Continue').click();
        await button('Continue server setup').waitFor();
        assert.match(await steps.innerText(), /Archive\s+Television/);
        await setupScreen(page, 'reopened-libraries');
        await button('Continue server setup').click();
        await button('Keep the existing administrator and finish').waitFor();
        assert.equal(await steps.locator('input[type=password]').count(), 0);
        await button('Keep the existing administrator and finish').click();
        await steps.getByRole('heading', { name: 'Server setup complete' }).waitFor();
        assert.equal(writes.filter(path => path === '/Startup/User').length, 1);
        assert.equal(writes.filter(path => path === '/Startup/Configuration').length, 1);
        assert.equal(writes.filter(path => path === '/Library/VirtualFolders').length, 2);
        await setupScreen(page, 'setup-complete');
        await button('Done').click();
        assert.equal(await field('Server URL').inputValue(), url);
        assert.equal(await field('Password').inputValue(), '');
      } else {
        await page.locator('.server-name').getByText('Studio').waitFor();
        assert.equal(await field('Server URL').inputValue(), base);
        assert.equal(await button('Set up server').count(), 0);
      }
      await field('Username').fill(owner);
      await field('Password').fill(password);
      const [login] = await Promise.all([page.waitForResponse(response =>
        new URL(response.url()).pathname === '/Users/AuthenticateByName' && response.request().method() === 'POST'), button('Sign in').click()]);
      assert.equal(login.status(), 200);
      const session = await login.json();
      assert.equal(session.User.Policy.IsAdministrator, true);
      if (setup) userId = session.User.Id;
      else assert.equal(session.User.Id, userId);
      if (!setup) await history(url, session, name === second ? 'record' : 'restored');
      const folders = await fetch(url + '/Library/VirtualFolders', { headers: { Authorization: 'MediaBrowser Token="' + session.AccessToken + '"' } });
      assert.equal(folders.status, 200);
      const entries = await folders.json();
      assert.deepEqual(entries.find(row => row.Name === 'Archive')?.Locations?.sort(), [films, extras].sort());
      assert.deepEqual(entries.find(row => row.Name === 'Television')?.Locations, [series]);
      assert.equal(entries.find(row => row.Name === 'Television')?.CollectionType, 'tvshows');
      if (name === second) {
        execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=6',
          '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '360', '-c:v', 'libvpx', '-deadline', 'realtime',
          '-cpu-used', '5', '-b:v', '128k', '-g', '12', '-c:a', 'libopus', film]);
        await writeFile(subtitle, '1\r\n00:02:29,000 --> 00:02:43,000\r\nCrossing the lake.\r\n');
        await makeSeriesFixture(series, film);
        const headers = { Authorization: 'MediaBrowser Token="' + session.AccessToken + '"' };
        assert.ok((await fetch(url + '/Library/Refresh', { headers, method: 'POST' })).ok);
        for (let attempt = 0; attempt < 75; attempt++) {
          const result = await fetch(url + '/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path,MediaStreams', { headers });
          assert.ok(result.ok);
          const items = (await result.json()).Items;
          const found = items.find(row => row.Path === film);
          episode = items.find(row => row.Type === 'Episode' && row.Name === 'Harbour' && row.SeriesName === 'Winter crossings');
          if (episode?.RunTimeTicks > episodeTicks && found?.RunTimeTicks > ticks && found.MediaStreams?.some(s => s.IsExternal && s.Type === 'Subtitle')) {
            savedMovie = found;
            break;
          }
          await page.waitForTimeout(400);
        }
        assert.ok(savedMovie?.Id, 'The library must index both the movie and its external subtitles before export');
        assert.ok(episode?.Id && episode.Id !== savedMovie.Id);
        assert.equal(episode.IndexNumber, 1);
        const progress = await fetch(url + '/UserItems/' + episode.Id + '/UserData', {
          headers: { ...headers, 'Content-Type': 'application/json' }, method: 'POST',
          body: JSON.stringify({ Played: false, PlaybackPositionTicks: episodeTicks }) });
        assert.equal(progress.status, 200);
        assert.equal((await progress.json()).PlaybackPositionTicks, episodeTicks);
        const poster = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:size=180x270',
          '-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']);
        const uploaded = await fetch(url + '/Items/' + savedMovie.Id + '/Images/Primary', {
          headers: { ...headers, 'Content-Type': 'image/png' }, method: 'POST', body: poster.toString('base64') });
        assert.ok(uploaded.ok);
        const favorite = await fetch(url + '/UserItems/' + savedMovie.Id + '/UserData', {
          headers: { ...headers, 'Content-Type': 'application/json' }, method: 'POST',
          body: JSON.stringify({ IsFavorite: true, Played: false, PlaybackPositionTicks: ticks }) });
        assert.equal(favorite.status, 200);
        assert.equal((await favorite.json()).PlaybackPositionTicks, ticks);
      } else if (played) {
        await resumeMovie(browser, url, password, session.User, savedMovie, played, 'jellyfin-reopened', {
          play: false,
          async inspectDetails(tab, read) {
            await assertArtwork(await read('Items/' + savedMovie.Id + '/Images/Primary'), 'red');
            await tab.locator('.detail-sheet[open]').getByRole('button', { name: 'Remove from favorites', exact: true }).waitFor();
          },
        });
        await resumeMovie(browser, url, password, session.User, episode, episodeStop, 'jellyfin-show-reopened',
          { play: false, series: episode.SeriesName });
      }
      assert.deepEqual(errors, []);
    } finally {
      t.diagnostic(JSON.stringify({ setup, writes, errors }));
      await page.close();
      await runtime.close();
    }
  }
  await visit(first, true);
  transfer('export-jf', 'db:export', ['--output', 'D:/exchange/returned.db'], first);
  await rename(database, join(work, 'offline-seed.db'));
  await copyFile(returned, database);
  const restored = transfer('import-jf', 'instance:prepare', ['--jellyfin', 'D:/exchange/media', '--paths', 'unchanged'], second);
  assert.equal(restored.serverId, seed.serverId);
  await visit(second, false);
  // The earlier standalone import/export intentionally retained its seed
  // and a manual copy. Neither file belongs to the subsequent guided return.
  const originalCatalogs = { initialSeed: join(work, 'offline-seed.db'), manualExport: returned, secondImport: database };
  const returnedCatalogs = { ...originalCatalogs, returned: join(work, 'native/instance/data/data/jellyfin.db') };

  async function guided(topic, name, extra, receiver, container) {
    const inbound = topic === 'from-jellyfin';
    let seedSchema = second;
    const source = { ...environment, ...receiver?.environment, MEDIAMANAGER_POSTGRES_SCHEMA: seedSchema,
      MEDIAMANAGER_MIGRATION_WORKSPACE: work, MEDIAMANAGER_MIGRATION_JELLYFIN: undefined };
    // The exported fixture was stopped above. Reuse its listener to
    // verify the complete first-run handoff at the original address.
    const port = inbound ? Number((await readFile(join(extra, 'config/network.xml'), 'utf8'))
      .match(/<InternalHttpPort>(\d+)<\/InternalHttpPort>/)?.[1]) : 0;
    if (inbound) assert.ok(port > 0);
    let runtime = await migrationServer(t, source, receiver ? undefined : work, port, inbound ? 'after-handoff' : false, container);
    const { base, info } = runtime;
    let catalogs = receiver ? originalCatalogs : returnedCatalogs;
    if (inbound) {
      const current = JSON.parse(await readFile(join(work, 'current.json'), 'utf8'));
      catalogs = { ...catalogs, reinstallSeed: join(current.instancePath, 'data/data/jellyfin.db') };
      assert.notEqual(current.postgresSchema, second);
      seedSchema = current.postgresSchema;
      schemas.push(seedSchema);
      const previous = JSON.parse(await readFile(join(root, '.mediamanager-handoff/previous-target.json'), 'utf8'));
      assert.equal(previous.postgresSchema, second);
    }
    let stopSampling, completed = false;
    assert.equal(info.StartupWizardCompleted, !inbound);
    const endpoint = inbound ? '/Startup/Import' : '/System/Migrations';
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 640 } });
    page.setDefaultTimeout(20000);
    const button = name => page.getByRole('button', { name, exact: true });
    const requests = [], operations = [], unexpected = [];
    const executionIds = new Set(), importTickets = new Set();
    page.on('request', request => {
      const { pathname } = new URL(request.url());
      if (inbound && pathname !== endpoint &&
        (/^\/Startup\//.test(pathname) || ['/Users/AuthenticateByName', '/System/Migrations'].includes(pathname)))
        unexpected.push(pathname);
      if (pathname === endpoint && request.method() === 'POST') {
        requests.push(request.url());
        const { action, id, ticket } = request.postDataJSON();
        operations.push(action);
        if (action === 'execute') {
          executionIds.add(id);
          if (inbound && ticket) importTickets.add(ticket);
        }
      }
    });
    const steps = page.locator('.connection-steps');
    try {
      if (topic === 'to-jellyfin') {
        await page.goto(player);
        await button('Media library').click();
        await page.getByLabel('Server URL').fill(base);
        await page.getByLabel('Server URL').press('Tab');
        await page.locator('.server-name').getByText('Studio').waitFor();
        await page.getByLabel('Username', { exact: true }).fill(owner);
        await page.getByLabel('Password', { exact: true }).fill(password);
        await button('Sign in').click();
        await openServerManager(page);
        await button('Create or migrate a server').click();
        await page.locator('[data-topic="' + topic + '"]').click();
        assert.deepEqual(requests, []);
        await button('Review on this server').click();
      } else {
        await checkEmptySetup(browser, base);
        await page.goto(base);
        await button('Import from Jellyfin').click();
        await steps.getByRole('heading', { name: 'Deployment' }).waitFor();
        await page.keyboard.press('Escape');
        await button('Import from Emby').click();
        await steps.getByRole('heading', { name: 'Deployment' }).waitFor();
        await steps.locator('.library-page-head .navigate').click();
        await button('Import from Jellyfin').click();
        await steps.getByRole('heading', { name: 'Deployment' }).waitFor();
        assert.deepEqual(unexpected, []);
      }
      if (!receiver) {
        await steps.getByRole('button', { name: /Access.*On the selected server/ }).click();
        await page.getByRole('option', { name: 'Administrator account only' }).click();
        await button('Continue').click();
        await steps.getByRole('heading', { name: 'Migration inventory' }).waitFor();
        const inventory = await steps.innerText();
        if (topic === 'to-jellyfin') {
          assert.match(inventory, /Administrators · 1/);
          assert.ok(inventory.includes(movies));
        } else {
          assert.match(inventory, /Manage server.*Migration inventory/);
          assert.ok(!inventory.includes(movies));
        }
        assert.deepEqual(requests, []);
        await button('Back to deployment').click();
      }
      if (receiver) {
        await steps.getByRole('button', { name: /Access.*On the selected server/ }).click();
        await page.getByRole('option', { name: 'Between computers' }).click();
        if (container) {
          await steps.getByRole('button', { name: /Source.*MediaManager.*Native installation/ }).click();
          await page.getByRole('option', { name: 'Docker container' }).click();
        }
        if (receiver.image) {
          await steps.getByRole('button', { name: /Destination.*Jellyfin.*Native installation/ }).click();
          await page.getByRole('option', { name: 'Docker container' }).click();
        }
        if (container || receiver.image) await setupScreen(page, 'jellyfin-' + name + '-deployment');
      }
      await button('Continue').click();
      if (receiver?.wholeInstance) {
        await steps.getByRole('button', { name: /Destination.*On the selected server/ }).click();
        await page.getByRole('option', { name: /Full Jellyfin installation.*isolated-receiver/ }).click();
        assert.equal(await steps.getByLabel('New folder', { exact: true }).count(), 0);
      } else if (receiver) {
        const remote = steps.getByRole('switch', { name: /Build the database on the SSH receiver/ });
        assert.equal(await remote.getAttribute('aria-checked'), 'false');
        await remote.click();
        assert.equal(await steps.getByLabel('New folder', { exact: true }).count(), 0);
      } else await steps.getByLabel('New folder', { exact: true }).fill(name);
      assert.equal(await steps.getByLabel('New PostgreSQL schema').count(), 0);
      const stopped = steps.getByRole('switch', { name: 'The other server is stopped' });
      if (!receiver)
        assert.equal(await steps.getByRole('switch', { name: 'Reuse the original metadata folder' }).getAttribute('aria-checked'), 'true');
      if (topic === 'from-jellyfin') {
        await steps.getByRole('button', { name: /Source.*native[/\\]instance/ }).waitFor();
        assert.equal(await steps.getByRole('switch', { name: /Save space by reading/ }).getAttribute('aria-checked'), 'true');
        await stopped.click();
      } else assert.equal(await stopped.count(), 0);
      await button('Review').click();
      if (inbound) {
        await steps.getByRole('heading', { name: /^(Media folders|Review migration)$/ }).waitFor();
        if (await steps.getByRole('heading', { name: 'Media folders', exact: true }).count()) {
          await setupScreen(page, 'jellyfin-reinstall-folders');
          await button('Review').click();
        }
      }
      await steps.getByRole('heading', { name: 'Review migration' }).waitFor();
      if (inbound) {
        assert.match(await steps.innerText(), /SQLite · [^\n]+ · Read in place/);
        assert.match(await steps.innerText(), /Metadata · /);
        await setupScreen(page, 'jellyfin-review');
        await steps.locator('details summary').click();
        assert.match(await steps.innerText(), /Metadata files · \d+/);
        assert.match(await steps.innerText(), /Storage volume 1\s+Free space · /);
        assert.match(await steps.innerText(), /SQLite · File size [^\n]+ · Size on disk /);
        assert.match(await steps.innerText(), /Already on disk\s+PostgreSQL · [\d.]+ [KMG]iB/);
        assert.match(await steps.innerText(), /Keep the previous PostgreSQL database/);
        assert.match(await steps.innerText(), /PostgreSQL setup databases \(1\) · [\d.]+ [KMG]iB/);
        assert.ok(!(await steps.innerText()).includes(second));
        assert.ok((await steps.innerText()).includes(join(environment.MEDIAMANAGER_INSTANCE, 'data/metadata')));
        assert.match(await steps.innerText(), /No extra copy of the original database or artwork/);
        await metadataScreen(page, 'jellyfin');
      }
      if (topic === 'from-jellyfin') assert.ok((await steps.innerText()).includes(movies));
      assert.ok((await steps.innerText()).includes(seed.serverId));
      assert.ok(!(await steps.innerText()).includes(environment.MEDIAMANAGER_POSTGRES));
      if (inbound) await steps.locator('details summary').click();
      await assert.rejects(readFile(join(work, name, 'instance/config/system.xml')), { code: 'ENOENT' });
      if (receiver) {
        const plan = await steps.innerText();
        assert.ok(plan.includes('isolated-receiver') && plan.includes(receiver.output));
        assert.ok(!plan.includes(receiver.destination));
        await assert.rejects(readFile(receiver.output), { code: 'ENOENT' });
        if (receiver.wholeInstance) {
          assert.match(plan, /accounts, configuration, artwork, cache, logs, plugins and private databases/);
          assert.doesNotMatch(plan, /only the database/);
          await setupScreen(page, container || receiver.image ? 'jellyfin-' + name + '-review' : 'jellyfin-ssh-review');
        }
        const consent = steps.getByRole('switch', { name: /I approve sending/ });
        const outage = steps.getByRole('switch', { name: /I approve a brief outage/ });
        async function rejectChange(change, problem, message) {
          await consent.click();
          await outage.click();
          await change();
          const rejection = await submitAndRead(page, base, endpoint, button('Start migration'), 'execute');
          assert.deepEqual(rejection, { problem });
          await steps.getByRole('heading', { name: 'Folders', exact: true }).waitFor();
          assert.match(await steps.innerText(), message);
          assert.deepEqual(await readdir(receiver.volume), []);
          assert.equal((await (await fetch(base + '/System/Info/Public')).json()).Id, seed.serverId);
        }
        async function reviewAgain() {
          await button('Review').click();
          await steps.getByRole('heading', { name: 'Review migration' }).waitFor();
          assert.equal(await consent.getAttribute('aria-checked'), 'false');
          assert.equal(await outage.getAttribute('aria-checked'), 'false');
        }
        if (receiver.wholeInstance) {
          // A new sender configuration generation must invalidate the review
          // before the running server is asked to stop, even on an unchanged mount.
          const changed = new Date(Date.now() - 60000);
          await rejectChange(() => utimes(join(root, 'config/system.xml'), changed, changed),
            'changed', /The source or plan changed/);
          await reviewAgain();
        }
        // The SSH account and output path stay the same while the destination
        // volume changes. No restart or database transfer is authorized.
        await rejectChange(async () => {
          await rename(receiver.volume, receiver.volume + '-original');
          await mkdir(receiver.volume, { mode: 0o700 });
        }, 'receiver-destination', /SSH destination changed.*mounted drive/);
        assert.deepEqual(await readdir(receiver.volume + '-original'), []);
        await setupScreen(page, 'jellyfin-' + name + '-replaced');
        await rename(receiver.volume, receiver.volume + '-replacement');
        await rename(receiver.volume + '-original', receiver.volume);
        await reviewAgain();
        await consent.click();
      }
      if (!receiver) {
        if (inbound) {
          // The server has already reviewed a healthy mount. Losing a
          // single referenced subtitle during shutdown must not publish
          // the new catalog or silently carry consent into another plan.
          const disconnected = join(work, 'disconnected.srt');
          await steps.getByRole('switch', { name: /allow only one server/ }).click();
          await steps.getByRole('switch', { name: /I checked the mounts/ }).click();
          await steps.getByRole('switch', { name: /I approve a brief outage/ }).click();
          const stopRejected = await watchHandoff(work, join(root, 'data/metadata'), 'jellyfin-rejected-import',
            { catalogs, sameSchemas: true });
          let rejected = false, moved = false;
          try {
            await rename(subtitle, disconnected);
            moved = true;
            await button('Start migration').click();
            await button('Review folders again').waitFor({ timeout: 60000 });
            assert.match(await steps.innerText(), /No switch was made/);
            assert.ok((await steps.innerText()).includes(subtitle));
            assert.equal(operations.filter(action => action === 'execute').length, 1);
            assert.ok(!operations.includes('activate') && !operations.includes('acknowledge'));
            assert.equal((await (await fetch(base + '/System/Info/Public')).json()).Id, info.Id);
            assert.equal(JSON.parse(await readFile(join(work, 'current.json'), 'utf8')).postgresSchema, seedSchema);
            await assert.rejects(readdir(join(work, name)), { code: 'ENOENT' });
            await setupScreen(page, 'jellyfin-missing-subtitle');
            rejected = true;
          } finally {
            try { await stopRejected(rejected); }
            finally { if (moved) await rename(disconnected, subtitle); }
          }
          const importStatus = url => url.pathname === endpoint;
          const loseStatus = async route => {
            const request = route.request();
            if (request.method() !== 'POST' || request.postDataJSON().action !== 'status') return route.continue();
            const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
            assert.equal(response.status(), 200);
            assert.equal((await response.json()).state, 'idle');
            await route.abort('connectionreset');
          };
          await page.route(importStatus, loseStatus);
          try {
            await button('Review folders again').click();
            await steps.getByText(/The connection was interrupted/).waitFor();
            assert.ok((await steps.innerText()).includes(subtitle));
            assert.deepEqual(operations.slice(-2), ['acknowledge', 'status']);
          } finally { await page.unroute(importStatus, loseStatus); }
          await button('Review folders again').click();
          await steps.getByRole('heading', { name: 'Folders', exact: true }).waitFor();
          assert.deepEqual(operations.slice(-3), ['acknowledge', 'status', 'status']);
          assert.equal(await stopped.getAttribute('aria-checked'), 'false');
          assert.equal(await steps.getByLabel('New folder', { exact: true }).inputValue(), name);
          await stopped.click();
          await button('Review').click();
          await steps.getByRole('heading', { name: 'Media folders', exact: true }).waitFor();
          await button('Review').click();
          await steps.getByRole('heading', { name: 'Review migration' }).waitFor();
          for (const label of [/allow only one server/, /I checked the mounts/, /I approve a brief outage/])
            assert.equal(await steps.getByRole('switch', { name: label }).getAttribute('aria-checked'), 'false');
          assert.equal(operations.filter(action => action === 'execute').length, 1);
        }
        if (!inbound) {
          assert.match(await steps.innerText(), /Already on disk\s+PostgreSQL · [\d.]+ [KMG]iB/);
          await setupScreen(page, 'jellyfin-return-review');
        }
        await steps.getByRole('switch', { name: /allow only one server/ }).click();
        const empty = steps.getByRole('switch', { name: /I checked the mounts/ });
        assert.equal(await empty.getAttribute('aria-checked'), 'false');
        await empty.click();
        await setupScreen(page, inbound ? 'jellyfin-reinstall-empty' : 'jellyfin-return-empty');
      }
      await steps.getByRole('switch', { name: !receiver && !inbound ? /Stop MediaManager and hand over/ : /I approve a brief outage/ }).click();
      // Classics is deliberately empty. The database receiver cannot
      // confirm its mount, unlike the full receiver with explicit consent.
      const needsMount = receiver && !receiver.wholeInstance;
      const resultTitle = needsMount ? 'Restore media paths' : 'Verification complete';
      stopSampling = await watchHandoff(work, join(environment.MEDIAMANAGER_INSTANCE, 'data/metadata'),
        receiver ? 'jellyfin-' + name : inbound ? 'jellyfin-in' : 'jellyfin-out',
        { receiver, catalogs });
      await button('Start migration').click();
      try {
        if (inbound) {
          const check = button('Recheck media folders');
          await check.waitFor({ timeout: 60000 });
          assert.match(await steps.innerText(), /setup-resume\.json/);
          assert.ok((await steps.innerText()).includes(series));
          assert.ok(!(await steps.innerText()).includes(films) && !(await steps.innerText()).includes(extras));
          assert.match(await steps.innerText(), /Series\s+Missing/);
          assert.equal(await button('Switch and sign in').count(), 0);
          await setupScreen(page, 'jellyfin-offline');
          const selected = JSON.parse(await readFile(join(work, 'current.json'), 'utf8'));
          assert.equal(selected.postgresSchema, seedSchema);
          const record = join(selected.instancePath, 'setup-resume.json');
          const readResult = async () => JSON.parse(await readFile(record, 'utf8'));
          const saved = await readResult();
          assert.equal(saved.receipt.ready, false);
          assert.equal(saved.receipt.output, join(work, name, 'instance'));
          await page.goto('about:blank');
          await runtime.close();
          runtime = await migrationServer(t, source, work, port, true);
          assert.equal(runtime.info.Id, info.Id);
          await page.goto(base);
          await button('Import from Jellyfin').click();
          await button('Continue').click();
          const code = steps.getByLabel('Resume code', { exact: true });
          await code.fill(randomUUID());
          await button('Check result').click();
          await steps.getByText(/This code is incorrect/).waitFor();
          assert.equal(await code.inputValue(), '');
          await code.fill(saved.code);
          await button('Check result').click();
          await check.waitFor();
          const resumed = await readResult();
          assert.ok(resumed.code !== saved.code);
          assert.equal(resumed.id, saved.id);
          assert.equal(resumed.receipt.schema, saved.receipt.schema);
          assert.ok(!(await steps.innerText()).includes(saved.code));
          await check.click();
          await steps.getByText(/folders are still empty or unavailable/).waitFor();
          assert.match(await steps.innerText(), /Series\s+Missing/);
          assert.ok(!(await steps.innerText()).includes(films) && !(await steps.innerText()).includes(extras));
          await setupScreen(page, 'jellyfin-mount-retry');
          await rename(series + '-offline', series);
          // Restoring Series does not approve an unrelated, readable volume
          // with a matching movie name at the previously verified film path.
          const originalFilms = join(work, 'offline-films');
          await rename(films, originalFilms);
          try {
            await mkdir(films);
            await writeFile(film, 'different volume');
            await check.click();
            await steps.getByText(/Folder changed\. Reconnect the original mount\./).waitFor();
            const notice = await steps.innerText();
            assert.ok(notice.includes(films) && !notice.includes(series) && !notice.includes(extras));
            assert.doesNotMatch(notice, /still empty or unavailable/);
            assert.equal(await button('Switch and sign in').count(), 0);
            assert.deepEqual(JSON.parse(await readFile(join(work, 'current.json'), 'utf8')), selected);
            await assert.rejects(readFile(join(work, name + '.storage.json')), { code: 'ENOENT' });
            await setupScreen(page, 'jellyfin-replaced-mount');
          } finally {
            await rename(films, join(work, 'replaced-films'));
            await rename(originalFilms, films);
          }
          // Lose both the committed response and the first status read.
          // The wizard must keep reading the same job without resubmitting.
          const dropped = ['recheck', 'status'];
          await page.route(url => url.pathname === endpoint, async route => {
            assert.equal(route.request().postDataJSON().action, dropped.shift());
            const response = await route.fetch();
            assert.ok(response.ok());
            const result = await response.json();
            assert.equal(result.id, saved.id);
            assert.equal(result.receipt.ready, true);
            assert.equal(result.receipt.schema, saved.receipt.schema);
            await route.abort('connectionreset');
          }, { times: 2 });
          await check.click();
          await button('Switch and sign in').waitFor();
          const ready = await readResult();
          assert.ok(ready.code !== resumed.code);
          assert.equal(ready.receipt.schema, saved.receipt.schema);
          assert.equal(ready.id, saved.id);
          assert.equal(operations.filter(action => action === 'recheck').length, 3);
          assert.deepEqual(operations.slice(-3), ['recheck', 'status', 'status']);
        }
        await steps.getByRole('heading', { name: resultTitle, exact: true }).waitFor({ timeout: 60000 });
      }
      catch (error) {
        t.diagnostic(JSON.stringify({ topic, name, operations, step: (await steps.innerText()).slice(0, 750) }));
        await setupScreen(page, 'jellyfin-interrupted-' + name, 'Migration interrupted', '.connection-steps');
        throw error;
      }
      assert.equal(operations.filter(action => action === 'execute').length, receiver?.wholeInstance ? 3 : receiver || inbound ? 2 : 1);
      if (inbound) {
        assert.equal(executionIds.size, 2);
        assert.equal(importTickets.size, 2);
      }
      if (receiver) assert.deepEqual(operations.slice(operations.indexOf('execute'), operations.lastIndexOf('execute') + 1),
        receiver.wholeInstance ? ['execute', 'review', 'execute', 'review', 'execute'] : ['execute', 'review', 'execute']);
      assert.ok(operations.slice(operations.lastIndexOf('execute') + 1).includes('status'));
      assert.ok(!operations.includes('activate'));
      assert.ok((await steps.innerText()).includes(resultTitle));
      assert.deepEqual([...new Set(requests)], [base + endpoint]);
      assert.ok(await steps.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      if (receiver) {
        assert.match(await steps.innerText(), /SHA-256 · [0-9a-f]{64}/);
        if (needsMount) {
          const text = await steps.innerText();
          assert.ok(text.includes('Jellyfin · ' + extras) && text.includes(receiver.output));
          assert.match(text, /only the database.*Restore the original path before scanning/s);
          await setupScreen(page, 'jellyfin-ssh-database-remount');
        }
        const target = join(receiver.output, 'instance');
        if (receiver.wholeInstance) {
          assert.match(await steps.innerText(), /Files sent · [1-9]\d*/);
          assert.ok((await steps.innerText()).includes(join(target, 'data')));
          for (const file of ['config/network.xml', 'data/data/device.txt', 'data/data/extension/private.db'])
            assert.deepEqual(await readFile(join(target, file)), await readFile(join(root, file)));
          assert.match(await readFile(join(target, 'config/system.xml'), 'utf8'), /Studio/);
          await setupScreen(page, container || receiver.image ? 'jellyfin-' + name + '-done' : 'jellyfin-ssh-done');
        }
        const db = new DatabaseSync(receiver.wholeInstance ? join(target, 'data/data/jellyfin.db') : receiver.output, { readOnly: true });
        try {
          assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
          const user = db.prepare('SELECT Id FROM Users WHERE Username = ?').get(owner);
          assert.equal(user.Id.replaceAll('-', '').toLowerCase(), userId.replaceAll('-', '').toLowerCase());
          if (receiver.wholeInstance) {
            const paths = db.prepare('SELECT Path FROM BaseItems WHERE Type=? AND Name=?')
              .all('MediaBrowser.Controller.Entities.CollectionFolder', 'Archive');
            assert.deepEqual(paths.map(row => row.Path), [join(target, 'data/root/default/Archive')]);
            const state = db.prepare('SELECT IsFavorite,PlaybackPositionTicks FROM UserData WHERE UserId=? AND lower(replace(ItemId,?,?))=?');
            for (const [item, position] of [[savedMovie, ticks], [episode, episodeTicks]]) {
              const rows = state.all(user.Id, '-', '', item.Id.replaceAll('-', '').toLowerCase());
              assert.ok(rows.some(row => row.PlaybackPositionTicks === position && (item !== savedMovie || row.IsFavorite === 1)));
            }
            const images = db.prepare('SELECT Path FROM BaseItemImageInfos WHERE Path IS NOT NULL').all();
            assert.ok(images.length > 0);
            for (const { Path } of images) {
              const file = Path.replace(/^%MetadataPath%/i, join(target, 'data/metadata'));
              assert.ok(file.startsWith(join(target, 'data/metadata') + '/'), file);
              assert.deepEqual(await readFile(file), await readFile(join(root, file.slice(target.length))));
            }
          }
        } finally { db.close(); }
        completed = true;
        return receiver.output;
      }
      if (topic === 'from-jellyfin') {
        const selected = async () => JSON.parse(await readFile(join(work, 'current.json'), 'utf8'));
        assert.deepEqual(unexpected, []);
        assert.match(await steps.innerText(), /sign in with a Jellyfin account/);
        assert.equal((await selected()).postgresSchema, seedSchema);
        const empty = await PostgresDatabase.open({ connectionString: source.MEDIAMANAGER_POSTGRES, schema: seedSchema,
          deferRuntimeSchemaInitialization: true });
        try { assert.deepEqual(await empty.rows('Users', { columns: ['Id'] }), []); }
        finally { await empty.close(); }
        assert.equal(await button('Keep the current server').count(), 1);
        assert.ok(await button('Switch and sign in').evaluate(node => {
          const box = node.getBoundingClientRect();
          return box.top >= 0 && box.bottom <= innerHeight && !!node.closest('.connection-body') && box.bottom <= node.closest('.connection-body').getBoundingClientRect().bottom;
        }));
        await setupScreen(page, 'jellyfin-switch');
        await steps.locator('details summary').click();
        assert.ok((await steps.innerText()).includes('Previous server settings'));
        await steps.locator('details summary').click();
        await button('Switch and sign in').click();
        await steps.getByRole('heading', { name: 'Switch requested' }).waitFor();
        for (let retry = 0; retry < 100 && (await selected()).postgresSchema === seedSchema; retry++)
          await new Promise(resolve => setTimeout(resolve, 250));
        assert.deepEqual(unexpected, []);
        assert.equal(operations.filter(action => action === 'activate').length, 1);
        const next = await selected();
        assert.match(next.postgresSchema, /^media_[a-f0-9]{32}$/);
        schemas.push(next.postgresSchema);
        assert.equal(next.instancePath, join(work, name, 'instance'));
        assert.equal(next.storageConfigurationPath, join(work, name + '.storage.json'));
        environment.MEDIAMANAGER_STORAGE = next.storageConfigurationPath;
        await page.locator('.server-name').getByText('Studio').waitFor();
        assert.equal(await steps.count(), 0);
        assert.deepEqual(unexpected, []);
        const user = page.getByLabel('Username', { exact: true }), secret = page.getByLabel('Password', { exact: true });
        assert.equal(await secret.inputValue(), '');
        await user.fill(owner);
        await secret.fill(password);
        const [response] = await Promise.all([page.waitForResponse(item =>
          new URL(item.url()).pathname === '/Users/AuthenticateByName' && item.request().method() === 'POST'),
          button('Sign in').click()]);
        const login = await response.json();
        assert.equal(response.status(), 200);
        assert.equal(login.ServerId, seed.serverId);
        assert.equal(login.User.Id, userId);
        assert.equal(login.User.Policy.IsAdministrator, true);
        await history(base, login, 'restored');
        played = await resumeMovie(browser, base, password, login.User, savedMovie, nativeEdits.ticks, 'jellyfin-reinstall', {
          caption: 'Crossing the lake.',
          async inspectDetails(tab, read) {
            const sheet = tab.locator('.detail-sheet[open]');
            await tab.waitForFunction(() => document.querySelector('.detail-sheet[open] .detail-poster')?.naturalWidth > 0);
            await assertArtwork(await read('Items/' + savedMovie.Id + '/Images/Primary'), 'red');
            const data = await (await read('UserItems/' + savedMovie.Id + '/UserData')).json();
            assert.equal(data.IsFavorite, false);
            await sheet.getByRole('button', { name: 'Favorite', exact: true }).click();
            await sheet.getByRole('button', { name: 'Remove from favorites', exact: true }).waitFor();
            await sheet.getByRole('button', { name: /^Subtitles / }).click();
            await tab.getByRole('option', { name: /English|\beng\b|\bSRT\b/i }).click();
          },
        });
        assert.ok(played > nativeEdits.ticks);
        episodeStop = await resumeMovie(browser, base, password, login.User, episode, nativeEdits.episodeTicks, 'jellyfin-show',
          { series: episode.SeriesName });
        assert.ok(episodeStop > nativeEdits.episodeTicks);
        completed = true;
        return next;
      }
      assert.match(await steps.innerText(), /MediaManager has stopped writing/);
      assert.match(await steps.innerText(), /--setup-after-handoff/);
      assert.equal((await fetch(base + '/System/Info/Public')).status, 503);
      await setupScreen(page, 'jellyfin-return-complete');
      await button('Done').click();
      completed = true;
      return join(work, name, 'instance');
    } finally {
      try { await stopSampling?.(completed); }
      finally { await page.close(); await runtime.close(); }
    }
  }
  // Run the independent transfer before handing off the local installation.
  const receiver = await receiverFixture(t, seed.serverId);
  await guided('to-jellyfin', 'ssh', undefined, receiver);
  await mkdir(join(root, 'data/data/extension'));
  await writeFile(join(root, 'data/data/extension/private.db'), Buffer.from([0, 0x7f, 0xff, 13, 10]));
  const libraries = [{ root: films }, { root: extras, allowEmpty: true }, { root: series }];
  const whole = await receiverFixture(t, seed.serverId, libraries);
  await guided('to-jellyfin', 'ssh-complete', undefined, whole);
  const image = transferImage();
  t.diagnostic('SSH transfer runtime ' + image);
  await t.test('SSH delivery handles a full disk, interruption, a modified partial file and a changed source', async sub => {
    await verifyTransferRecovery(sub, { server, serverId: seed.serverId, source: root, work, schema: second, libraries, image });
  });
  const databaseTarget = await receiverFixture(t, seed.serverId, undefined, image);
  await guided('to-jellyfin', 'ssh-docker', undefined, databaseTarget);
  const instanceTarget = await receiverFixture(t, seed.serverId, libraries, image);
  await guided('to-jellyfin', 'ssh-docker-complete', undefined, instanceTarget, { image, movies, ssh: instanceTarget.sender });
  const nativeTarget = await receiverFixture(t, seed.serverId, libraries);
  await guided('to-jellyfin', 'ssh-to-native', undefined, nativeTarget, { image, movies, ssh: nativeTarget.sender });
  const native = await guided('to-jellyfin', 'native');
  // Inspect the persisted identity before a scan can replace the record.
  // Its configuration moved with the instance. Its media did not move.
  const collection = 'MediaBrowser.Controller.Entities.CollectionFolder';
  const sqlite = new DatabaseSync(join(native, 'data/data/jellyfin.db'), { readOnly: true });
  let archiveId;
  try {
    const records = sqlite.prepare('SELECT Id, Path FROM BaseItems WHERE Type=? AND Name=?').all(collection, 'Archive');
    assert.equal(records.length, 1);
    assert.equal(records[0].Path, join(native, 'data/root/default/Archive'));
    archiveId = records[0].Id;
    assert.ok(archiveId);
  } finally { sqlite.close(); }
  const artwork = join(root, 'data/metadata');
  const stopReferenceSampling = await watchHandoff(work, artwork, 'jellyfin-cold-start',
    { catalogs: returnedCatalogs, sameSchemas: true });
  try {
    nativeEdits = await verifyJellyfinReturn(t, server, { root: native, serverId: seed.serverId, userId,
      account: { Username: owner, Pw: password }, movies, artwork, image,
      film, subtitle, movie: savedMovie, episode, ticks, episodeTicks });
  } finally { await stopReferenceSampling(!!nativeEdits); }
  // The Classics library stays intentionally empty. The TV volume is
  // unplugged while setup imports the catalog and returned after restart.
  await rename(series, series + '-offline');
  const third = await guided('from-jellyfin', 'third', native);
  environment.MEDIAMANAGER_INSTANCE = third.instancePath;
  await assert.rejects(readFile(join(environment.MEDIAMANAGER_INSTANCE, 'data/data/jellyfin.db')), { code: 'ENOENT' });
  const migrated = await PostgresDatabase.open({ connectionString: environment.MEDIAMANAGER_POSTGRES, schema: third.postgresSchema,
    deferRuntimeSchemaInitialization: true });
  try {
    const folders = await migrated.rows('BaseItems', { where: { Type: collection }, columns: ['Id', 'Path'] });
    const archive = folders.find(row => row.Id.toLowerCase() === archiveId.toLowerCase());
    assert.equal(archive?.Path, join(third.instancePath, 'data/root/default/Archive'));
  } finally { await migrated.close(); }
  await visit(third.postgresSchema, false);
  await nativeEdits.verifyStopped();
});
