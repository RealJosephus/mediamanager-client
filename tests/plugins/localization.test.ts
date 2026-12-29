import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import { resolveSchemaText, validatePluginManifest } from '../../packages/plugin-sdk/src/index.ts';
import { applyLocaleEnvironment, pluginLabel, supportedLocaleCatalog } from '../../packages/i18n/src/index.ts';
import { createMessageLookup } from '../../packages/plugin-sdk/src/locale.ts';
import adminLabels from '../../packages/plugins/media-browser-labels.mjs';
import accessLabels from '../../packages/plugins/access-labels.mjs';
import managerLabels from '../../packages/plugins/source-mediamanager/admin-labels.mjs';
import embyLabels from '../../packages/plugins/source-emby/admin-labels.mjs';
import { storageAdmin } from '../../packages/plugins/source-mediamanager/storage-admin.mjs';
import { accountEditor } from '../../packages/plugins/source-mediamanager/account-admin.mjs';
import { nodePackages } from '../../packages/plugins/source-mediamanager/node-admin.mjs';
import { packageSettings } from '../../packages/plugins/source-mediamanager/node-settings.mjs';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { localize } from '../../packages/plugins/localize.mjs';

test('package labels, descriptions and choices independently match locale, script and language', async () => {
  const declarations = [{ id: 'Choice', kind: 'select',
    label: { 'en-US': 'default', 'en-GB': 'UK', fr: 'generic', 'zh-Hant': 'traditional', 'zh-HK': 'local', zh: 'shared', 'zh-Hans': 'simplified' },
    description: { 'en-US': 'help', 'fr-FR': 'regional', 'zh-TW': 'TW', 'zh-CN': 'CN' },
    options: [{ value: 'sample', label: { 'en-US': 'sample', 'fr-CA': 'exact', 'zh-Hant': 'script' } }] }];
  for (const [locale, title, description, choice] of [
    ['fr-CA', 'generic', 'regional', 'exact'], ['fr-FR', 'generic', 'regional', 'exact'],
    ['zh-Hant-HK-u-nu-hanidec', 'local', 'TW', 'script'], ['zh-MO', 'local', 'TW', 'script'],
    ['zh-Hant', 'traditional', 'TW', 'script'], ['zh-Hans-SG', 'simplified', 'CN', 'script'],
    ['en-AU', 'UK', 'help', 'sample'], ['de-DE', 'default', 'help', 'sample'],
  ] as const) {
    const form = await packageSettings(declarations, { Choice: 'sample' }, true, locale, async () => []);
    const field = form.fields[0]!;
    assert.deepEqual([field.label, field.description, field.options?.[0]?.label], [title, description, choice], locale);
  }
});

function translationKeys(code: string) {
  const keys: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'tr') {
      const key = node.arguments[0];
      if (key && ts.isStringLiteralLike(key)) keys.push(key.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile('plugin.mjs', code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS));
  return keys;
}

test('translation coverage reads decoded literal keys and ignores comments and dynamic expressions', () => {
  assert.deepEqual(translationKeys("tr('Title\\n{tracks}'); tr(\"It\\u2019s done\"); /* tr('ignored') */ tr(key)"),
    ['Title\n{tracks}', 'It’s done']);
});

test('shared administrator translations preserve placeholders, user data and server command identifiers', async () => {
  const fields = (text: string) => text.match(/\{\w+\}/g)?.sort() ?? [];
  const dictionary: Record<string, readonly string[]> = adminLabels;
  for (const table of [adminLabels, accessLabels, managerLabels, embyLabels]) for (const [source, row] of Object.entries(table)) {
    assert.equal(row.length, supportedLocaleCatalog.length - 1, source);
    for (const label of row) {
      assert.ok(label.trim(), source);
      assert.deepEqual(fields(label), fields(source), source);
    }
  }
  for (const module of ['access', 'setup']) {
    const code = await readFile(new URL('../../packages/plugins/media-browser-' + module + '.mjs', import.meta.url), 'utf8');
    for (const key of translationKeys(code)) assert.ok(accessLabels[key] ?? dictionary[key], key);
  }
  for (const module of ['accounts', 'profile', 'admin', 'backups', 'clients', 'keys', 'libraries', 'library-options', 'library-providers',
    'channels', 'lineups', 'live', 'logs', 'mappings', 'network', 'packages', 'policy', 'policy-access', 'policy-choices',
    'provider-defaults', 'schedules', 'server-lists', 'stream-info', 'system', 'user-choice', 'viewers']) {
    const code = await readFile(new URL('../../packages/plugins/media-browser-' + module + '.mjs', import.meta.url), 'utf8');
    for (const key of translationKeys(code)) assert.ok(dictionary[key], module + ' ' + key);
    if (['system', 'packages', 'policy', 'schedules', 'library-options', 'stream-info'].includes(module)) for (const map of code.matchAll(/new Map\(\[([\s\S]*?)\]\)/g)) {
      for (const match of map[1]!.matchAll(/\['[\w-]+', '([^']+)'\]/g)) assert.ok(dictionary[match[1]!], match[1]);
    }
  }
  for (const module of ['quick-connect', 'media-browser-metadata', 'metadata-form', 'metadata-refresh', 'metadata-images', 'artwork-fields', 'artwork-remote',
    'metadata-subtitles', 'subtitle-search', 'metadata-lyrics', 'metadata-linked-lyrics', 'metadata-identification']) {
    const code = await readFile(new URL('../../packages/plugins/' + module + '.mjs', import.meta.url), 'utf8');
    for (const key of translationKeys(code)) assert.ok(dictionary[key], module + ' ' + key);
    for (const pattern of [/\bsection\('[^']+', '([^']+)'/g,
      /\b(?:line|numeric|date|select|names)\(\w+, '[^']+', '([^']+)'/g]) {
      for (const match of code.matchAll(pattern)) assert.ok(dictionary[match[1]!], module + ' ' + match[1]);
    }
  }
  const manager = { ...dictionary, ...managerLabels };
  for (const module of ['storage-model', 'storage-instances', 'storage-mounts', 'storage-management']) {
    const code = await readFile(new URL('../../packages/plugins/source-mediamanager/' + module + '.mjs', import.meta.url), 'utf8');
    for (const key of translationKeys(code)) assert.ok(manager[key], module + ' ' + key);
    if (module === 'storage-model') for (const match of code.matchAll(/\['[\w-]+', '([^']+)'\]/g)) assert.ok(manager[match[1]!], match[1]);
  }
  for (const module of ['account', 'library', 'node', 'storage']) {
    const code = await readFile(new URL('../../packages/plugins/source-mediamanager/' + module + '-admin.mjs', import.meta.url), 'utf8');
    for (const key of translationKeys(code)) assert.ok(manager[key], module + ' ' + key);
    if (module === 'storage' || module === 'node') for (const map of code.matchAll(/new Map\(\[([\s\S]*?)\]\)/g)) {
      for (const match of map[1]!.matchAll(/\['[\w-]+', '([^']+)'\]/g)) assert.ok(manager[match[1]!], match[1]);
    }
  }
  for (const module of ['admin', 'generic-edit', 'network-admin', 'encoder-pages', 'hardware', 'image-tonemapping']) {
    const code = await readFile(new URL('../../packages/plugins/source-emby/' + module + '.mjs', import.meta.url), 'utf8');
    for (const key of translationKeys(code)) assert.ok(Object.hasOwn(embyLabels, key), key);
  }
  const id = 'a'.repeat(32);
  const source = adminOperations(async path => {
    if (path === 'System/Configuration') return Response.json({ CorsHosts: ['*'], PathSubstitutions: [], CastReceiverApplications: [] });
    if (path === 'System/Configuration/network') return Response.json({ CertificatePassword: 'private-value' });
    if (path === 'System/Info/Public') return Response.json({ Version: '10.11.0' });
    if (path === 'Users') return Response.json([{ Id: id, Name: 'Create account' }]);
    if (path === 'System/Configuration/livetv') return Response.json({
      TunerHosts: [{ Type: 'm3u', Id: 'tuner', FriendlyName: 'Live TV sources', AllowStreamSharing: true }], ListingProviders: [],
    });
    if (path === 'LiveTv/TunerHosts/Types') return Response.json([{ Id: 'm3u' }]);
    if (path === 'Users/' + id) return Response.json({ Name: '{name}', Configuration: {}, Policy: {} });
    if (path === 'ScheduledTasks/' + id) return Response.json({ Name: 'Daily', State: 'Idle', Triggers: [] });
    throw Error('unexpected path');
  }, 'https://server.example/');
  for (const { value } of supportedLocaleCatalog) {
    const tr = localize(adminLabels, value);
    const rules = await source.loadAdminState('server', undefined, value);
    const [origins, substitutions, receivers] = rules.schema.sections[0]!.fields;
    assert.equal(origins!.columns![0]!.label, tr('Allowed origin'));
    assert.equal(substitutions!.columns![1]!.label, tr('Client path'));
    assert.equal(receivers!.columns![0]!.label, tr('Receiver application ID'));
    const network = await source.loadAdminState('network', undefined, value);
    const passwordFields = network.schema.sections[0]!.fields;
    assert.equal(passwordFields[0]!.description, tr('Leave blank to keep the stored value.'));
    assert.equal(passwordFields[1]!.label, tr('Clear stored value'));
    assert.doesNotMatch(JSON.stringify(network), /private-value/);
    const sources = await source.loadAdminState('live-sources', undefined, value);
    const tuner = sources.schema.sections.find(section => section.id === 'TunerHosts:0');
    assert.equal(tuner?.title, 'M3U · Live TV sources');
    assert.equal(tuner?.fields.find(field => field.id.endsWith(':AllowStreamSharing'))?.label, tr('Share live streams'));
    assert.equal(tuner?.fields.at(-1)?.confirmMessage, tr('Remove {name} from live TV?', { name: 'M3U · Live TV sources' }));
    const users = await source.loadAdminState('users', undefined, value);
    assert.equal(users.pages?.[0]?.label, 'Create account');
    assert.equal(users.schema.sections[0]?.title, tr('Create account'));
    const task = await source.loadAdminState('task:' + id, undefined, value);
    assert.equal(task.schema.sections[0]?.fields[0]?.label, 'Daily');
    const daily = task.schema.sections[1]?.fields[0]?.options?.[0];
    assert.equal(daily?.value, 'DailyTrigger');
    assert.equal(daily?.label, tr('Daily'));
    const account = await source.loadAdminState('user:' + id, undefined, value);
    assert.ok(account.schema.sections.flatMap(section => section.fields).find(field =>
      field.id === 'renameUser')?.confirmMessage?.includes('{name}'));
  }
  assert.equal((await source.loadAdminState('users', undefined, 'zh-CN')).schema.sections[0]?.title, '创建账号');
  assert.equal((await source.loadAdminState('users', undefined, 'es-AR')).schema.sections[0]?.title, 'Crear cuenta');
});

test('switching languages updates source-specific forms and feedback without translating identifiers or names', async () => {
  const id = 'a'.repeat(32), folder = 'b'.repeat(32), name = 'Read only', path = '/Films/{name}';
  const profile = { id: 'EDGE', url: 'https://proxy.example/', separateKey: true };
  let checkResult = 'verified';
  const request = async (route: string) => {
    if (route === 'System/Configuration') return Response.json({ ServerName: name });
    if (route === 'Backup') return Response.json([{ Path: 'Daily.zip', DateCreated: '2025-03-26T14:35:22Z',
      ServerVersion: '13.0.0', BackupEngineVersion: '1.0.0', Options: { Database: true, Metadata: true, Subtitles: true, Trickplay: true } }]);
    if (route === 'Storage/Status') return Response.json({ instances: [], delivery: {
      revision: 'one', streamProxy: { selected: 'EDGE', profiles: [profile] }, matroskaProxy: { mode: 'external', profile: 'EDGE' },
      mounts: [{ path, instanceId: name, writes: ['create'], available: true, caseSensitive: true, streamDelivery: [] }],
    } });
    if (route === 'Storage/Status?checkProxy=EDGE&revision=one') return Response.json({ revision: 'one', id: 'EDGE', result: checkResult });
    if (route === 'Plugins') return Response.json([{ Id: id, Name: name }]);
    if (route === 'Plugins?includeNodeDetails=true') return Response.json([]);
    if (route === 'Users/' + id + '?includeSubtitlePermissions=true') return Response.json({ Id: id, Name: name, Configuration: {},
      Policy: { EnabledFolders: [], BlockedMediaFolders: [folder], EnabledChannels: [], BlockedChannels: [], EnableLyricManagement: true,
        EnableSubtitleManagement: false, EnableEmbySubtitleDownloading: true, EnableEmbySubtitleDeletion: false } });
    if (route === 'Library/SelectableMediaFolders') return Response.json([{ Id: folder, Name: name }]);
    if (route === 'Channels') return Response.json({ Items: [] });
    throw Error('unexpected path ' + route);
  };
  const session = adminOperations(request, 'https://library.example/', { labels: managerLabels, extension: storageAdmin(request),
    accountEditor: accountEditor(request), packages: { local: nodePackages(request) } });
  for (const { value } of supportedLocaleCatalog) {
    const tr = localize({ ...adminLabels, ...managerLabels }, value);
    const view = await session.loadAdminState(undefined, undefined, value);
    const fields = view.schema.sections.flatMap(section => section.fields);
    assert.equal(view.values.ServerName, name);
    assert.equal(view.values.streamProxy, 'EDGE');
    assert.equal(fields.find(field => field.id === 'streamProxy')?.label, tr('Streaming proxy'));
    const filter = fields.find(field => field.id === 'matroskaProxy');
    assert.equal(view.values.matroskaProxy, 'external:EDGE');
    assert.equal(filter?.label, tr('MKV track filtering proxy'));
    assert.equal(filter?.description, tr('Save to offer compatible clients a proxy that removes unselected tracks from MKV clusters. Storage delivery and the server’s outbound proxy are configured separately.'));
    assert.deepEqual(filter?.options, [{ value: 'disabled', label: tr('Disabled') },
      { value: 'built-in', label: tr('Built-in server proxy') },
      { value: 'external:EDGE', label: tr('External proxy') + ' · EDGE · ' + profile.url }]);
    assert.equal(fields.find(field => field.id === 'checkMount.0')?.label, tr('Check access to {path}', { path }));
    assert.equal(view.values['mountStatus.0'], [name, tr('Create files'), tr('Case sensitive')].join(' · '));
    assert.equal(view.values['proxyProfile.EDGE'], tr('Separate encryption key set'));
    const checked = await session.performAdminAction('checkProxy.EDGE', {}, view.baselineSnapshot);
    assert.equal(checked.message, profile.url + ' · ' + tr('Signing and encryption keys verified.'));
    checkResult = 'incompatible';
    const old = await session.performAdminAction('checkProxy.EDGE', {}, view.baselineSnapshot);
    assert.equal(old.outcome, 'blocked');
    assert.equal(old.message, profile.url + ' · ' + tr('The keys are valid. Update the external proxy to support MKV window tickets.'));
    checkResult = 'verified';
    for (const content of ['Database', 'Metadata', 'Subtitles', 'Timeline previews']) {
      assert.ok(Object.hasOwn(adminLabels, content));
      assert.ok(String(view.values['manifest.0']).includes(tr(content)));
    }
    const plugins = await session.loadAdminState('plugins');
    assert.equal(plugins.pages?.find(page => page.value === 'plugin:' + id)?.label, name);
    assert.equal(plugins.pages?.find(page => page.value === 'local-packages')?.label, tr('Server directories and plugin caches'));
    const local = await session.loadAdminState('local-packages');
    assert.equal(local.schema.sections[0]?.fields[0]?.label, tr('Package directory'));
    const user = await session.loadAdminState('user:' + id);
    const setting = (key: string) => user.schema.sections.flatMap(section => section.fields).find(field => field.id === 'policy.' + key);
    assert.equal(setting('EnableSubtitleManagement')?.label, tr('Allow subtitle uploads and downloads'));
    assert.equal(setting('EnableEmbySubtitleDownloading')?.label, tr('Allow subtitle downloads through Emby'));
    assert.equal(setting('EnableEmbySubtitleDeletion')?.label, tr('Allow subtitle deletion through Emby'));
    const control = user.schema.sections.flatMap(section => section.fields).find(field => field.id === 'policy.BlockedMediaFolders');
    assert.equal(control?.description, tr('Selecting any entries allows all others, overriding the allowed list.'));
    assert.deepEqual(control?.options, [{ label: name, value: folder }]);
  }
});

test('administrator display formats follow device preferences while server timestamps keep their identity', async () => {
  const timestamp = '2025-03-26T14:35:22.7654321Z';
  const keys = [{ AccessToken: 'hidden-value', AppName: 'Office', DateCreated: timestamp },
    { AccessToken: 'other', AppName: 'Travel', DateCreated: '2025-03-26' }];
  const source = adminOperations(async path => {
    if (path === 'System/Info') return Response.json({ Id: 's1', ServerName: 'Library' });
    if (path === 'System/Info/Storage') return Response.json({ Libraries: [
      { Name: 'Fixed', Folders: [{ Path: '/Network', StorageType: 'Network' }, { Path: '/vendor', StorageType: 'Daily' }] },
    ], CacheFolder: { Path: '/cache', FreeSpace: 1536, UsedSpace: 512, StorageType: 'Ram' } });
    if (path === 'Library/VirtualFolders') return Response.json([
      { Name: 'Films', Locations: [], RefreshStatus: 'Active', RefreshProgress: 22.5 },
      { Name: 'Music', Locations: [], RefreshStatus: 'Queued' },
    ]);
    if (path === 'Auth/Keys') return Response.json({ Items: keys });
    throw Error('unexpected path');
  }, 'https://server.example/');
  for (const hourCycle of ['h23', 'h12'] as const) {
    const formats = { formatLocale: 'de-DE', hourCycle };
    const system = await source.loadAdminState('system', undefined, 'zh-CN', formats);
    assert.equal(system.schema.sections[0]?.title, '服务器信息');
    assert.ok(String(system.values['storage:0']).includes('1,5 KiB'));
    assert.ok(String(system.values['storage:0']).includes('内存盘'));
    assert.equal(system.values['storage:1'], '/Network\n网络驱动器');
    assert.equal(system.values['storage:2'], '/vendor\nDaily');
    const lib = await source.loadAdminState('library:Films', undefined, 'zh-CN', formats);
    assert.ok(String(lib.values.scanStatus).includes((0.225).toLocaleString('de-DE', { style: 'percent', minimumFractionDigits: 1 })));
    const libraries = await source.loadAdminState('libraries', undefined, 'zh-CN', formats);
    assert.equal(libraries.values['scanStatus:0'], lib.values.scanStatus);
    assert.match(String(lib.values.scanStatus), /^运行中 /u);
    assert.equal(libraries.values['scanStatus:1'], '排队中');
    let view = await source.loadAdminState('keys', undefined, 'zh-CN', formats);
    const rendered = new Date(timestamp).toLocaleString('de-DE', { hourCycle });
    assert.equal(view.values['keyInfo:0'], rendered);
    assert.ok(view.schema.sections[1]?.fields.at(-1)?.confirmMessage?.includes(rendered));
    assert.equal(view.values['keyInfo:1'], '2025-03-26');
    const reveal = () => source.performAdminAction('revealKey:0', {}, view.baselineSnapshot);
    assert.equal((await reveal()).secret, 'hidden-value');
    view = await source.loadAdminState('keys', undefined, 'zh-CN', formats);
    // Both timestamps have the same localized display value.
    keys[0]!.DateCreated = timestamp.replace('7654321', '7654322');
    await assert.rejects(reveal(), /configuration-changed/);
    keys[0]!.DateCreated = timestamp;
  }
});

test('browser translations cover all locales, keys and interpolation fields', async () => {
  const root = new URL('../../packages/plugins/web-browser/', import.meta.url);
  const read = async (tag: string) => JSON.parse(await readFile(new URL('locales/' + tag + '.json', root), 'utf8')) as Record<string, string>;
  const english = await read('en-US');
  const fields = (text: string) => text.match(/\{\w+\}/g)?.sort() ?? [];
  for (const { value } of supportedLocaleCatalog) {
    const messages = await read(value);
    assert.deepEqual(Object.keys(messages).sort(), Object.keys(english).sort(), value);
    for (const [key, message] of Object.entries(messages)) {
      assert.ok(message.trim(), value + ' ' + key);
      assert.deepEqual(fields(message), fields(english[key]!), value + ' ' + key);
    }
  }
  for (const file of ['browser', 'controls', 'preferences']) {
    const code = await readFile(new URL(file + '.mjs', root), 'utf8');
    for (const key of translationKeys(code)) assert.ok(english[key], file + ' ' + key);
  }
  const locales = { 'en-US': english, 'zh-TW': await read('zh-TW'), 'zh-HK': await read('zh-HK') };
  assert.equal(createMessageLookup(locales, 'zh-MO')('privacyAndData'), locales['zh-HK'].privacyAndData);
  assert.equal(createMessageLookup(locales, 'zh-Hant')('privacyAndData'), locales['zh-TW'].privacyAndData);
  assert.equal(createMessageLookup(locales, 'xx')('editName', { name: '{name}' }), 'Edit {name}');
});

test('installed packages own their schema translations and preserve source and field identities', async () => {
  const root = new URL('../../packages/plugins/', import.meta.url);
  let translated = 0;
  try {
    await applyLocaleEnvironment({ uiLocale: 'es-AR' });
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const data = await readFile(new URL(entry.name + '/manifest.json', root), 'utf8');
      const checked = validatePluginManifest(JSON.parse(data));
      assert.ok(checked.valid, entry.name);
      const manifest = checked.manifest;
      if (manifest.localizedNames?.['es-ES']) assert.equal(pluginLabel(manifest), manifest.localizedNames['es-ES']);
      const schema = manifest.uiSchema;
      if (!schema) continue;
      const keys = schema.sections.flatMap(section => [section.titleKey, ...section.fields.flatMap(field =>
        [field.labelKey, field.descriptionKey, field.confirmMessageKey, ...(field.options?.map(option => option.labelKey) ?? [])])]);
      for (const { value } of supportedLocaleCatalog) {
        if (value === 'en-US') continue;
        for (const key of keys.filter(Boolean)) {
          assert.ok(key && schema.i18n?.[value]?.[key], manifest.id + ' ' + value + ' ' + key);
          assert.equal(resolveSchemaText(schema, key, '', value), schema.i18n[value][key]);
          if (value === 'es-ES') assert.equal(resolveSchemaText(schema, key, '', 'es-AR'), schema.i18n[value][key]);
          translated++;
        }
      }
      assert.equal(resolveSchemaText(schema, 'unknown', 'Unknown field', 'es-AR'), 'Unknown field');
      assert.equal(JSON.stringify(manifest), JSON.stringify(JSON.parse(data)));
    }
    assert.ok(translated > 300);
  } finally { await applyLocaleEnvironment({ uiLocale: 'en-US' }); }
});
