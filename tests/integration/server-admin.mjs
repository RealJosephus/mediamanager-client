import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMemoryBackend, createScopedStorage, isInputField, isUiFieldVisible, validImageAttachment, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { artworkSamples, assertArtwork } from './artwork.mjs';
import { connectReceiver } from './remote-session.mjs';
import { verifyAccountNotifications } from './account-notifications.mjs';
import { connectSource as connectEmby } from '../../packages/plugins/source-emby/catalog.mjs';

export async function verifyLibraryOptions(owner, page, read, restore, kind = 'mediamanager') {
  const original = await read();
  const id = original.ItemId || original.Id;
  assert.ok(id);
  const view = await owner.loadAdminState(page);
  assert.ok(validateUiSchema(view.schema).valid);
  const fields = view.schema.sections.flatMap(section => section.fields);
  const languages = 'options.SubtitleDownloadLanguages';
  const english = kind === 'emby' ? 'en' : 'eng';
  assert.ok(fields.find(field => field.id === languages)?.options.some(choice => choice.value === english));
  assert.equal(fields.find(field => field.id === 'options.PreferredMetadataLanguage').kind, 'select');
  assert.ok(!view.editableFields.includes('options.TypeOptions'));
  assert.ok(!view.editableFields.includes('options.PathInfos'));
  try {
    const saved = await owner.saveAdminState({ [languages]: [english], 'options.PreferredMetadataLanguage': 'it' }, view.baselineSnapshot);
    assert.deepEqual(saved.values[languages], [english]);
    const current = (await read()).LibraryOptions;
    assert.deepEqual(current.SubtitleDownloadLanguages, [english]);
    assert.equal(current.PreferredMetadataLanguage, 'it');
    assert.deepEqual(current.PathInfos, original.LibraryOptions.PathInfos);
    const movie = saved.pages.find(link => link.value.endsWith(':type:Movie'));
    assert.ok(movie);
    const detail = await owner.loadAdminState(movie.value);
    assert.ok(validateUiSchema(detail.schema).valid);
    const providers = detail.schema.sections.flatMap(section => section.fields).find(field => field.fixedRows);
    assert.ok(providers);
    const rows = detail.values[providers.id];
    const next = rows.map((row, i) => i ? row : { ...row, enabled: row.enabled === 'yes' ? 'no' : 'yes' });
    const changed = await owner.saveAdminState({ [providers.id]: next }, detail.baselineSnapshot);
    assert.deepEqual(changed.values[providers.id], next);
    const updated = (await read()).LibraryOptions;
    const options = updated.TypeOptions.find(row => row.Type === 'Movie');
    assert.equal(options[providers.id.slice('options.'.length)].includes(next[0].name), next[0].enabled === 'yes');
    assert.deepEqual(updated.SubtitleDownloadLanguages, [english]);
    assert.deepEqual(updated.PathInfos, original.LibraryOptions.PathInfos);
  } finally { await restore({ Id: id, LibraryOptions: original.LibraryOptions }); }
  const restored = (await read()).LibraryOptions;
  assert.deepEqual(restored.SubtitleDownloadLanguages ?? [], original.LibraryOptions.SubtitleDownloadLanguages ?? []);
  assert.deepEqual(restored.TypeOptions, original.LibraryOptions.TypeOptions);
  assert.deepEqual(restored.PathInfos, original.LibraryOptions.PathInfos);
}

async function selectServerPath(owner, view, field, target, type = 'directory') {
  const browse = parent => owner.browseAdminDirectory(view.baselineSnapshot, field, parent);
  const seen = new Set();
  let choices = await browse();
  for (;;) {
    const choice = choices.find(row => row.value === target && (row.kind ?? 'directory') === type);
    if (choice) return choice.value;
    const parent = choices.filter(row => row.kind !== 'file' && !seen.has(row.value) && target.startsWith(row.value.replace(/\/+$/, '') + '/'))
      .sort((a, b) => b.value.length - a.value.length)[0];
    assert.ok(parent, 'The fixture ' + type + ' must be available to the server path picker');
    seen.add(parent.value);
    choices = await browse(parent.value);
  }
}

export async function verifyEncoding(owner, read, restore, media) {
  const path = 'System/Configuration/encoding';
  const original = await read(path);
  const view = await owner.loadAdminState('encoding');
  assert.ok(validateUiSchema(view.schema).valid);
  const field = id => view.schema.sections[0].fields.find(field => field.id === id);
  assert.equal(field('TranscodingTempPath').kind, 'directory-picker');
  assert.equal(field('FallbackFontPath').kind, 'directory-picker');
  assert.equal(field('EncodingThreadCount').kind, 'select');
  assert.equal(view.values.EncodingThreadCount, String(original.EncodingThreadCount));
  assert.ok(!view.editableFields.includes('EncoderAppPathDisplay'));
  assert.ok(!view.editableFields.includes('EncoderAppPath'));
  const extensions = 'AllowOnDemandMetadataBasedKeyframeExtractionForExtensions';
  const changes = { H264Crf: original.H264Crf === 22 ? 23 : 22, DownMixAudioBoost: original.DownMixAudioBoost === 1.8 ? 1.9 : 1.8,
    EncodingThreadCount: original.EncodingThreadCount === 1 ? '2' : '1' };
  if (Object.hasOwn(original, extensions)) changes[extensions] = [{ extension: 'MKV' }, { extension: '.WebM' }];
  try {
    const saved = await owner.saveAdminState(changes, view.baselineSnapshot);
    const current = await read(path);
    assert.equal(current.EncodingThreadCount, Number(changes.EncodingThreadCount));
    assert.equal(current.H264Crf, changes.H264Crf);
    assert.equal(current.DownMixAudioBoost, changes.DownMixAudioBoost);
    assert.equal(saved.values.EncodingThreadCount, changes.EncodingThreadCount);
    if (changes[extensions]) assert.deepEqual(current[extensions], ['mkv', 'webm']);
    for (const key of ['EncoderAppPath', 'EncoderAppPathDisplay', 'HardwareDecodingCodecs', 'FallbackFontPath', 'TranscodingTempPath']) {
      assert.deepEqual(current[key], original[key]);
    }
  } finally { await restore(original); }
  const restored = await read(path);
  for (const key of Object.keys(changes)) assert.deepEqual(restored[key], original[key]);
  const next = await owner.loadAdminState('encoding');
  const FallbackFontPath = await selectServerPath(owner, next, 'FallbackFontPath', media);
  try {
    const saved = await owner.saveAdminState({ FallbackFontPath }, next.baselineSnapshot);
    assert.equal(saved.values.FallbackFontPath, media);
    assert.equal((await read(path)).FallbackFontPath, media);
  } finally { await restore(original); }
  assert.equal((await read(path)).FallbackFontPath, original.FallbackFontPath);
}

export async function verifyNfoAccount(owner, read, restore, packages = false) {
  const path = 'System/Configuration/xbmcmetadata';
  const original = await read(path);
  const normalize = value => value?.replaceAll('-', '').toLowerCase() ?? '';
  const visible = await read('Users');
  const user = visible.find(item => normalize(item.Id) !== normalize(original.UserId));
  assert.ok(user?.Name);
  const id = normalize(user.Id);
  const editor = async page => {
    const form = await owner.loadAdminState(page);
    assert.ok(validateUiSchema(form.schema).valid);
    const field = form.schema.sections.flatMap(section => section.fields).find(field => field.id === 'UserId');
    assert.equal(field.kind, 'select');
    assert.equal(field.options.find(option => option.value === id).label, user.Name);
    assert.ok(!JSON.stringify(form).includes('AuthenticationProviderId'));
    return form;
  };
  const named = await editor('xbmcmetadata');
  const rest = ({ UserId, ...other }) => other;
  try {
    const updated = await owner.saveAdminState({ UserId: id }, named.baselineSnapshot);
    assert.equal(updated.values.UserId, id);
    const after = await read(path);
    assert.equal(normalize(after.UserId), id);
    assert.deepEqual(rest(after), rest(original));
    let active = updated;
    if (packages) {
      const installed = await read('Plugins?includeNodeDetails=true');
      const images = installed.find(item => item.NodePackage?.id === 'local-images');
      assert.equal(images?.Status, 'Active');
      assert.deepEqual(images.NodePackage.extensions, ['localImage']);
      const listing = await owner.loadAdminState('installed', 'form', 'en-US');
      const section = listing.schema.sections.find(group => group.title === images.Name + ' ' + images.Version);
      const features = section.fields.find(field => field.label === 'Active extensions');
      assert.equal(listing.values[features.id], 'Local image discovery');
      const nfo = installed.find(item => item.NodePackage?.id === 'nfo');
      assert.equal(nfo.NodePackage.settings.find(item => item.id === 'UserId').editor, 'user');
      assert.ok(!Object.hasOwn(nfo.NodePackage, 'overriddenSettings'));
      active = await editor('plugin:' + nfo.Id);
      assert.equal(active.values.UserId, id);
      assert.ok(!Object.hasOwn(active.values, 'restoreDefault:UserId'));
    }
    const cleared = await owner.saveAdminState({ UserId: '' }, active.baselineSnapshot);
    assert.equal(cleared.values.UserId, '');
    assert.equal(normalize((await read(path)).UserId), '');
  } finally { await restore(original); }
  const restored = await read(path);
  assert.equal(normalize(restored.UserId), normalize(original.UserId));
  assert.deepEqual(rest(restored), rest(original));
}

export async function verifyProviderDefaults(owner, read, restore) {
  const path = 'System/Configuration', choices = 'Libraries/AvailableOptions?LibraryContentType=movies&IsNewLibrary=false';
  const original = await read(path);
  const movie = document => document.MetadataOptions.find(item => item.ItemType === 'Movie');
  const options = async () => (await read(choices)).TypeOptions.find(item => item.Type === 'Movie');
  const before = await options();
  const group = before.MetadataFetchers.length ? 'MetadataFetchers' : 'ImageFetchers';
  const provider = before[group][0];
  assert.ok(provider);
  const disabled = 'Disabled' + group;
  const order = group === 'MetadataFetchers' ? 'MetadataFetcherOrder' : 'ImageFetcherOrder';
  const general = await owner.loadAdminState('server');
  assert.ok(!general.editableFields.includes('MetadataOptions'));
  const index = await owner.loadAdminState(general.pages.find(page => page.value === 'provider-defaults').value);
  assert.ok(validateUiSchema(index.schema).valid);
  const detail = await owner.loadAdminState(index.pages.find(page => page.value.endsWith(':Movie')).value);
  assert.ok(validateUiSchema(detail.schema).valid);
  assert.deepEqual(detail.values[disabled], movie(original)[disabled]);
  const name = provider.Name;
  const blocked = detail.values[disabled].filter(entry => entry.toLowerCase() !== name.toLowerCase());
  if (provider.DefaultEnabled) blocked.push(name);
  try {
    const saved = await owner.saveAdminState({ [disabled]: blocked, [order]: [{ name }] }, detail.baselineSnapshot);
    assert.deepEqual(saved.values[disabled], blocked);
    assert.deepEqual(saved.values[order], [{ name }]);
    const updated = await read(path);
    assert.deepEqual(movie(updated), { ...movie(original), [disabled]: blocked, [order]: [name] });
    const others = document => document.MetadataOptions.filter(item => item.ItemType !== 'Movie');
    assert.deepEqual(others(updated), others(original));
    assert.deepEqual(updated.PluginRepositories, original.PluginRepositories);
    assert.equal((await options())[group].find(item => item.Name === name).DefaultEnabled, !provider.DefaultEnabled);
    const current = await owner.loadAdminState('provider-defaults');
    const columns = current.schema.sections[0].fields.find(field => field.id === 'types').columns;
    const extra = columns[0].options.find(option => !current.values.types.some(row => row.type === option.value));
    assert.ok(extra);
    const template = await read(path + '/MetadataOptions/Default');
    await owner.saveAdminState({ types: [...current.values.types, { row: '', type: extra.value }] }, current.baselineSnapshot);
    const extended = await read(path);
    assert.deepEqual(extended.MetadataOptions.slice(0, -1), updated.MetadataOptions);
    assert.deepEqual(extended.MetadataOptions.at(-1), { ...template, ItemType: extra.value });
  } finally { await restore(original); }
  assert.deepEqual((await read(path)).MetadataOptions, original.MetadataOptions);
  assert.equal((await options())[group].find(item => item.Name === name).DefaultEnabled, provider.DefaultEnabled);
}

export async function verifyServerLists(owner, read, restore, kind = 'mediamanager') {
  const original = await read();
  const view = await owner.loadAdminState('server');
  assert.ok(validateUiSchema(view.schema).valid);
  const fields = view.schema.sections.flatMap(section => section.fields);
  const examples = {
    PathSubstitutions: [{ From: '/mnt/remote/tv', To: '/local/tv' }, { From: '/mnt/remote', To: '/local' }],
    ContentTypes: [{ Name: '/mnt/example-books', Value: 'books' }],
    CastReceiverApplications: [{ Id: 'ABCD1234', Name: 'Guest display' }],
    CorsHosts: ['https://cast.example', 'https://player.example:4443'],
    SortRemoveWords: ['a', 'an', 'the'], SortRemoveCharacters: [',', '-'], SortReplaceCharacters: ['.', '+'], CodecsUsed: ['h264'],
  };
  const changes = {};
  for (const [key, entries] of Object.entries(examples)) {
    if (kind !== 'mediamanager' && !Array.isArray(original[key])) continue;
    assert.equal(fields.find(field => field.id === key)?.kind, 'record-list', key);
    assert.ok(view.editableFields.includes(key));
    changes[key] = entries.map(entry => typeof entry === 'string' ? { entry } : { row: '', ...entry });
  }
  assert.ok(Object.keys(changes).length > 0);
  const preferences = {};
  for (const [key, value] of Object.entries({ MinResumePct: 6, MaxResumePct: 91, MinResumeDurationSeconds: 125,
    MinAudiobookResume: 7, MaxAudiobookResume: 3 })) {
    if (kind !== 'mediamanager' && typeof original[key] !== 'number') continue;
    assert.equal(fields.find(field => field.id === key)?.step, 1, key);
    preferences[key] = value;
  }
  for (const [key, value] of Object.entries({ PreferredMetadataLanguage: 'it', MetadataCountryCode: 'IT', UICulture: 'fr-FR' })) {
    if (kind !== 'mediamanager' && !Object.hasOwn(original, key)) continue;
    const field = fields.find(field => field.id === key);
    assert.equal(field.kind, 'select', key);
    if (kind === 'mediamanager' && key === 'UICulture') {
      assert.deepEqual(field.options.map(option => option.value), ['en-US']);
      assert.equal(view.values.UICulture, 'en-US');
      continue;
    }
    assert.ok(field.options.length > 1, key);
    preferences[key] = (field.options.find(entry => entry.value === value)
      ?? field.options.find(entry => entry.value && entry.value !== original[key])).value;
  }
  try {
    const saved = await owner.saveAdminState({ ...changes, ...preferences }, view.baselineSnapshot);
    const current = await read();
    for (const [key, value] of Object.entries(preferences)) {
      assert.equal(current[key], value, key);
      assert.equal(saved.values[key], value, key);
    }
    for (const key of Object.keys(changes)) {
      assert.deepEqual(current[key], examples[key], key);
      assert.deepEqual(saved.values[key], changes[key].map((row, i) => 'row' in row ? { ...row, row: 'row.' + i } : row), key);
    }
    assert.deepEqual(current.PluginRepositories, original.PluginRepositories);
    assert.deepEqual(current.MetadataOptions, original.MetadataOptions);
    assert.equal(current.ServerName, original.ServerName);
  } finally { await restore(original); }
  const restored = await read();
  for (const key of [...Object.keys(changes), ...Object.keys(preferences)]) assert.deepEqual(restored[key], original[key], key);
}

export async function verifyTimelinePreviews(owner, read, restore) {
  const original = await read();
  const current = original.TrickplayOptions;
  assert.ok(current && Array.isArray(current.WidthResolutions));
  const general = await owner.loadAdminState('server');
  assert.equal(general.editableFields.includes('TrickplayOptions'), false);
  const link = general.pages.find(page => page.value === 'trickplay');
  assert.ok(link);
  const view = await owner.loadAdminState(link.value);
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(view.values.WidthResolutions, current.WidthResolutions.map(width => ({ width: String(width) })));
  const changes = { WidthResolutions: [{ width: '256' }, { width: '480' }], Interval: 7500,
    ProcessPriority: 'Idle', ScanBehavior: 'Blocking', TileWidth: 6, TileHeight: 8, ProcessThreads: 2, Qscale: 6, JpegQuality: 85 };
  try {
    const saved = await owner.saveAdminState(changes, view.baselineSnapshot);
    for (const [field, value] of Object.entries(changes)) assert.deepEqual(saved.values[field], value, field);
    const updated = await read();
    assert.deepEqual(updated.TrickplayOptions, { ...current, ...changes, WidthResolutions: [256, 480] });
    assert.equal(updated.ServerName, original.ServerName);
    assert.deepEqual(updated.PluginRepositories, original.PluginRepositories);
  } finally { await restore(original); }
  assert.deepEqual((await read()).TrickplayOptions, current);
}

async function createCertificate(folder, name, password) {
  const temporary = await mkdtemp(join(tmpdir(), 'mm-test-cert-'));
  try {
    const key = join(temporary, 'localhost.key'), certificate = join(temporary, 'localhost.pem');
    execFileSync('openssl', ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-keyout', key, '-out', certificate], { stdio: 'pipe' });
    const bundle = execFileSync('openssl', ['pkcs12', '-export', '-inkey', key, '-in', certificate,
      '-passout', 'stdin'], { input: password + '\n' });
    await writeFile(join(folder, name), bundle, { flag: 'wx' });
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export async function verifyNetworkSettings(owner, read, restore, kind, folder, visiblePath = folder, verifyCertificate) {
  const original = await read();
  const view = await owner.loadAdminState('network');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.equal(!!view.pages?.some(link => link.value === 'outbound-proxy'), kind === 'mediamanager');
  if (kind === 'mediamanager') {
    const network = () => owner.loadAdminState('outbound-proxy');
    const initial = await network(), password = randomUUID();
    assert.equal(initial.values.mode, 'system');
    assert.ok(validateUiSchema(initial.schema).valid);
    try {
      const manual = await owner.saveAdminState({ mode: 'manual', address: 'http://127.0.0.1:8128',
        exceptions: 'localhost, .example.org, 192.168.0.0/16', username: 'admin-fixture', password }, initial.baselineSnapshot);
      assert.equal(manual.values.mode, 'manual');
      assert.equal(manual.values.address, 'http://127.0.0.1:8128');
      assert.ok(manual.editableFields.includes('forget'));
      assert.ok(!JSON.stringify(manual).includes(password) && !JSON.stringify(manual).includes('admin-fixture'));
      const replacement = randomUUID();
      const rotated = await owner.saveAdminState({ username: 'admin-fixture', password: replacement }, manual.baselineSnapshot);
      assert.deepEqual(rotated.values, manual.values);
      assert.ok(rotated.editableFields.includes('forget'));
      assert.ok(!JSON.stringify(rotated).includes(replacement));
      const updated = await owner.saveAdminState({ exceptions: '10.0.0.0/8' }, rotated.baselineSnapshot);
      assert.ok(updated.editableFields.includes('forget'));
      assert.equal(updated.values.exceptions, '10.0.0.0/8');
      const moved = await owner.saveAdminState({ address: 'http://127.0.0.1:8129/' }, updated.baselineSnapshot);
      assert.equal(moved.values.address, 'http://127.0.0.1:8129');
      assert.ok(!moved.editableFields.includes('forget'));
      const direct = await owner.saveAdminState({ mode: 'direct' }, moved.baselineSnapshot);
      assert.equal(direct.values.mode, 'direct');
      assert.equal(direct.values.address, '');
      assert.equal(direct.values.exceptions, '');
      assert.ok(!direct.editableFields.includes('forget'));
    } finally {
      const restored = await owner.saveAdminState({ mode: 'system' }, (await network()).baselineSnapshot);
      assert.equal(restored.values.mode, 'system');
    }
    assert.deepEqual(await read(), original);
  }
  const fields = view.schema.sections.flatMap(section => section.fields);
  assert.equal(fields.find(field => field.id === 'InternalHttpPort').kind, 'number');
  assert.equal(view.values.InternalHttpPort, kind === 'emby' ? original.HttpServerPortNumber : original.InternalHttpPort);
  assert.equal(view.values.CertificatePassword, '');
  assert.equal(fields.find(field => field.id === 'CertificatePath').kind, 'file-picker');
  const keys = ['LocalNetworkSubnets', 'RemoteIPFilter', 'LocalNetworkAddresses'];
  if (kind === 'emby') {
    assert.equal(fields.find(field => field.id === 'HttpsMode').kind, 'select');
    assert.ok(!view.editableFields.includes('ServerName'));
  } else keys.push('KnownProxies', 'VirtualInterfaceNames', 'PublishedServerUriBySubnet');
  for (const key of keys) {
    assert.equal(fields.find(field => field.id === key).kind, 'record-list', key);
    assert.ok(view.editableFields.includes(key));
  }
  const expected = kind === 'emby'
    ? { LocalNetworkSubnets: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '192.0.2.0/24'] }
    : { VirtualInterfaceNames: [...original.VirtualInterfaceNames, 'test-interface-*'],
      PublishedServerUriBySubnet: ['192.0.2.0/24=https://library.example/test', '198.51.100.0/24=proxy.example:8096'] };
  const changes = Object.fromEntries(Object.entries(expected).map(([key, entries]) => [key, entries.map(entry => {
    if (key !== 'PublishedServerUriBySubnet') return { entry };
    const [scope, address] = entry.split('=');
    return { scope, address };
  })]));
  // Keep the HTTP listener intact. Only the ephemeral instance sees this encrypted bundle.
  const name = 'Test & server ' + randomUUID() + '.pfx', password = randomUUID();
  await createCertificate(folder, name, password);
  try {
    const path = await selectServerPath(owner, view, 'CertificatePath', join(visiblePath, name), 'file');
    await assert.rejects(owner.saveAdminState({ CertificatePath: visiblePath }, view.baselineSnapshot), /forbidden/);
    const saved = await owner.saveAdminState({ ...changes, CertificatePath: path, CertificatePassword: password }, view.baselineSnapshot);
    const current = await read();
    assert.equal(current.CertificatePath, path);
    if (verifyCertificate) await verifyCertificate(password, current);
    assert.equal(saved.values.CertificatePath, path);
    assert.equal(saved.values.CertificatePassword, '');
    assert.ok(!JSON.stringify(saved).includes(password));
    for (const [key, expectedValues] of Object.entries(expected)) {
      assert.deepEqual(current[key], expectedValues, key);
      assert.deepEqual(saved.values[key], changes[key], key);
    }
    assert.equal(current.ServerName, original.ServerName);
    assert.equal(current.PublicHttpsPort, original.PublicHttpsPort);
    assert.deepEqual(current.RemoteIPFilter, original.RemoteIPFilter);
    const clear = 'clearSecret:CertificatePassword';
    const cleared = await owner.saveAdminState({ CertificatePath: '', ...saved.editableFields.includes(clear) && { [clear]: true } },
      saved.baselineSnapshot);
    assert.equal(cleared.values.CertificatePath, '');
    assert.ok(!(await read()).CertificatePath);
  } finally {
    try { await restore(original); }
    finally { await rm(join(folder, name), { force: true }); }
  }
  const restored = await read();
  assert.equal(restored.CertificatePath ?? '', original.CertificatePath ?? '');
  for (const key of Object.keys(expected)) assert.deepEqual(restored[key], original[key], key);
}

export async function verifyBranding(owner, read, restore, kind = 'mediamanager', version = '') {
  const original = await read();
  const text = { LoginDisclaimer: 'Welcome\nPrivate library', CustomCss: 'body {\n  color: #333;\n}' };
  try {
    const view = await owner.loadAdminState('Branding');
    assert.ok(validateUiSchema(view.schema).valid);
    for (const key of Object.keys(text)) {
      assert.equal(view.values[key], original[key] ?? '');
      assert.ok(view.editableFields.includes(key));
    }
    const changed = await owner.saveAdminState(text, view.baselineSnapshot);
    const actual = await read();
    for (const [key, value] of Object.entries(text)) {
      assert.equal(changed.values[key], value);
      assert.equal(actual[key], value);
    }
    let cleared = await owner.saveAdminState({ CustomCss: '' }, changed.baselineSnapshot);
    assert.equal(cleared.values.CustomCss, '');
    assert.equal(cleared.values.LoginDisclaimer, text.LoginDisclaimer);
    assert.equal((await read()).CustomCss ?? '', '');
    const pictures = state => state.schema.sections.find(section => section.id === 'splashscreen')?.fields;
    if (kind === 'emby') {
      assert.equal(pictures(cleared), undefined);
      return;
    }
    const preserved = kind === 'jellyfin' && Number(version.split('.')[0]) >= 13;
    const hidden = preserved || kind === 'jellyfin' && /^10\.(?:9|10)\./.test(version);
    if (preserved) {
      assert.equal(Object.hasOwn(await read(), 'SplashscreenLocation'), false);
      assert.equal(cleared.values.brandingWarning, undefined);
      assert.ok(pictures(cleared).some(field => field.id === 'uploadSplashscreen'));
    } else if (hidden) {
      assert.equal(Object.hasOwn(await read(), 'SplashscreenLocation'), false);
      assert.ok(cleared.values.brandingWarning);
      if (!cleared.values.SplashscreenEnabled) {
        assert.deepEqual(pictures(cleared).map(field => field.id), ['deleteSplashscreen']);
        cleared = await owner.saveAdminState({ SplashscreenEnabled: true }, cleared.baselineSnapshot);
      }
      assert.equal((await read()).SplashscreenEnabled, true);
    } else assert.deepEqual(pictures(cleared).map(field => field.id), ['uploadSplashscreen']);
    const colors = ['red', 'blue'];
    let active = cleared;
    let lastImage;
    for (const [index, bytes] of artworkSamples().entries()) {
      const upload = pictures(active).find(field => field.id === 'uploadSplashscreen');
      assert.equal(upload.attachment, 'image');
      const result = await owner.performAdminAction(upload.id, { [upload.id]: 'data:image/png;base64,' + bytes.toString('base64') },
        active.baselineSnapshot);
      assert.equal(result.outcome, 'completed');
      active = await owner.loadAdminState('Branding');
      assert.ok(validateUiSchema(active.schema).valid);
      assert.doesNotMatch(JSON.stringify(active), /splashscreen-upload|data:image/);
      assert.equal(active.values.LoginDisclaimer, text.LoginDisclaimer);
      assert.equal(active.values.SplashscreenEnabled, cleared.values.SplashscreenEnabled);
      const field = pictures(active).find(value => value.kind === 'image-preview');
      const data = await owner.readAdminImage(active.baselineSnapshot, field.id);
      assert.ok(validImageAttachment(data));
      await assertArtwork(await fetch(data), colors[index]);
      if (preserved) {
        active = await owner.saveAdminState({ CustomCss: index ? '' : text.CustomCss }, active.baselineSnapshot);
        assert.equal(await owner.readAdminImage(active.baselineSnapshot, field.id), data);
      }
      lastImage = data;
    }
    await owner.performAdminAction('deleteSplashscreen', {}, active.baselineSnapshot);
    const removed = await owner.loadAdminState('Branding');
    const generated = pictures(removed).find(field => field.kind === 'image-preview');
    if (hidden && generated) {
      const restored = await owner.readAdminImage(removed.baselineSnapshot, generated.id);
      assert.ok(validImageAttachment(restored));
      assert.ok(restored !== lastImage, 'Deleting the custom image must remove the blue upload');
    } else assert.deepEqual(pictures(removed).map(field => field.id), ['uploadSplashscreen']);
    assert.equal(removed.values.LoginDisclaimer, text.LoginDisclaimer);
  } finally {
    await restore(original);
    const restored = await read();
    for (const key of Object.keys(text)) assert.equal(restored[key] ?? '', original[key] ?? '');
  }
}

// The recurring timer uses future broadcasts. Only the dedicated capture
// check schedules the current program against a real transport stream.
function recordingListings(kids) {
  const category = kids ? '<category>kids</category>' : '';
  const first = Math.floor(Date.now() / 3600000) * 3600000 + 36 * 3600000;
  const xmlDate = ms => new Date(ms).toISOString().replaceAll(/[-:T]/gu, '').slice(0, 14) + ' +0000';
  const listings = [first, first + 86400000].map((start, index) =>
    '<programme start="' + xmlDate(start) + '" stop="' + xmlDate(start + 3600000) + '" channel="c1">' +
    '<title>Studio reports</title><sub-title>Report ' + (index + 1) + '</sub-title>' +
    category + '<episode-num system="xmltv_ns">0.' + index + '.0</episode-num>' +
    (index === 0 ? '<new />' : '<previously-shown />') + '</programme>');
  const now = Date.now();
  const current = '<programme start="' + xmlDate(now - 600000) + '" stop="' + xmlDate(now + 3600000) +
    '" channel="c1"><title>Morning shuttle</title>' + category + '</programme>';
  return { first, xml: current + listings.join('') };
}

async function verifyRecorder(recorder, first, embyChannels, capture) {
  const secondGuide = embyChannels?.liveTv;
  const start = new Date(first - 3600000).toISOString(), end = new Date(first + 26 * 3600000).toISOString();
  const deadline = Date.now() + 90000;
  let episodes = [];
  do {
    const stations = await recorder.listChannels();
    const channel = stations.find(entry => entry.name === 'Local channel');
    if (channel) {
      episodes = (await recorder.epgGrid(start, end, [channel.id])).filter(row => row.title === 'Studio reports');
      if (episodes.length === 2) break;
    }
    await delay(500);
  } while (Date.now() < deadline);
  assert.deepEqual(episodes.map(row => [Date.parse(row.startIso), row.isSeries, row.indicators.repeat]),
    [[first, true, false], [first + 86400000, true, true]]);
  const [pilot] = episodes;
  const details = await recorder.programDetails(pilot.id);
  assert.deepEqual([details.id, details.title, details.startIso, details.endIso, details.channel.id, details.channel.name],
    [pilot.id, pilot.title, pilot.startIso, pilot.endIso, pilot.channelId, 'Local channel']);
  const presentation = await recorder.presentation({ television: false });
  assert.ok(presentation.search?.groups.includes('programs'));
  const search = text => recorder.searchCatalog(presentation.revision, { text, group: 'programs', offset: 0, limit: 10 });
  const reports = await search('reports');
  assert.deepEqual(reports.entries.map(item => item.id).sort(), episodes.map(item => item.id).sort());
  assert.ok(reports.entries.every(item => item.kind === 'program' && item.channelId === pilot.channelId && item.broadcast));
  assert.deepEqual((await search('No scheduled title')).entries, []);
  const savedChannels = async () => (await recorder.listFavoriteChannels(0, 13)).map(entry => entry.id);
  let channelFilter;
  if (secondGuide) {
    // Both independent source plugins read the guide assembled from the real
    // playlist and XML listings. Favorites belong to the logged-in viewer.
    const tags = await recorder.listChannelTags(0, 21, 'Ki');
    assert.deepEqual(tags.map(row => row.name), ['Kids']);
    assert.deepEqual(await secondGuide.listChannelTags(0, 21, ''), tags);
    assert.deepEqual(await secondGuide.listChannelTags(0, 21, 'missing'), []);
    channelFilter = { tagIds: [tags[0].id] };
    for (const guide of [recorder, secondGuide]) {
      assert.deepEqual((await guide.listChannels(0, 13, channelFilter)).map(row => row.id), [pilot.channelId]);
      assert.deepEqual(await guide.listChannels(1, 13, channelFilter), []);
      assert.deepEqual(await guide.listFavoriteChannels(0, 13, channelFilter), []);
    }
  } else assert.equal(recorder.listChannelTags, undefined);
  assert.ok(!(await savedChannels()).includes(pilot.channelId));
  await recorder.setFavorite(pilot.channelId, true);
  try {
    assert.ok((await savedChannels()).includes(pilot.channelId));
    if (secondGuide) {
      assert.deepEqual((await recorder.listFavoriteChannels(0, 13, channelFilter)).map(row => row.id), [pilot.channelId]);
      assert.deepEqual(await secondGuide.listFavoriteChannels(0, 13, channelFilter), []);
    }
    assert.equal((await recorder.listChannels()).find(row => row.id === pilot.channelId)?.favorite, true);
  } finally { await recorder.setFavorite(pilot.channelId, false); }
  assert.ok(!(await savedChannels()).includes(pilot.channelId));
  const range = await recorder.guideRange();
  assert.ok(Date.parse(range.startIso) < first && Date.parse(range.endIso) >= Date.parse(episodes[1].endIso));
  const live = await recorder.listSuggestedPrograms({ when: 'now' }, 0, 1);
  assert.deepEqual(live.entries.map(row => [row.channel.name, row.channel.id, row.channelId, row.title]),
    [['Local channel', pilot.channelId, pilot.channelId, 'Morning shuttle']]);
  assert.equal(live.next, null);
  const upcoming = await recorder.listSuggestedPrograms({ when: 'upcoming' }, 0, 3);
  assert.deepEqual(upcoming.entries.map(row => row.id), episodes.map(row => row.id));
  assert.equal(upcoming.next, null);
  const filter = { when: 'upcoming', category: 'series' };
  const page = await recorder.listSuggestedPrograms(filter, 0, 1);
  assert.deepEqual(page.entries.map(row => row.id), [episodes[0].id]);
  assert.equal(page.next, 1);
  const tail = await recorder.listSuggestedPrograms(filter, page.next, 1);
  assert.deepEqual(tail.entries.map(row => row.id), [episodes[1].id]);
  assert.equal(tail.next, null);
  assert.deepEqual([...page.entries, ...tail.entries].map(row => [row.id, row.channel.name, row.startIso]),
    episodes.map(row => [row.id, 'Local channel', row.startIso]));
  assert.deepEqual(await recorder.listSuggestedPrograms({ when: 'upcoming', category: 'movie' }, 0, 1),
    { entries: [], next: null });
  const input = { programId: pilot.id, channelId: pilot.channelId, recordAnyTime: true, startIso: pilot.startIso, endIso: pilot.endIso };
  const defaults = await recorder.recordingDefaults({ ...input, series: false });
  await recorder.scheduleRecording({ ...input, series: false, options: { defaults,
    changes: { prePaddingSeconds: 22, postPaddingSeconds: 72 } } });
  const solo = (await recorder.listRecordingTimers()).find(row => !row.series && row.programId === pilot.id);
  assert.equal(solo?.status, 'New');
  assert.deepEqual([solo.prePaddingSeconds, solo.postPaddingSeconds], [22, 72]);
  const scheduled = await recorder.programDetails(pilot.id);
  assert.equal(scheduled.timerId, solo.id);
  assert.equal((await recorder.recordingTimer(scheduled.timerId, false)).postPaddingSeconds, 72);
  await recorder.editRecordingTimer(solo.id, false, { expected: solo, prePaddingSeconds: 37, postPaddingSeconds: 95 });
  const changed = (await recorder.listRecordingTimers()).find(row => !row.series && row.id === solo.id);
  assert.deepEqual([changed?.prePaddingSeconds, changed?.postPaddingSeconds], [37, 95]);
  await assert.rejects(recorder.cancelRecordingTimer(solo.id, false, solo), /timer-changed/);
  await recorder.cancelRecordingTimer(changed.id, false, changed);
  assert.deepEqual(await recorder.listRecordingTimers(), []);

  await recorder.scheduleRecording({ ...input, series: true });
  const timers = await recorder.listRecordingTimers();
  const rule = timers.find(row => row.series);
  assert.equal(rule?.title, pilot.title);
  const repeat = await recorder.programDetails(episodes[1].id);
  assert.equal(repeat.timerId, undefined);
  assert.equal(repeat.recording, false);
  assert.equal(repeat.seriesTimerId, rule.id);
  assert.equal((await recorder.recordingTimer(repeat.seriesTimerId, true)).title, rule.title);
  assert.equal(rule.recordAnyChannel, false);
  assert.equal(rule.recordNewOnly, true);
  const occurrences = rows => rows.filter(row => !row.series).sort((a, b) => a.startIso.localeCompare(b.startIso));
  assert.deepEqual(occurrences(timers).map(row => [row.programId, row.status]), [[pilot.id, 'New'], [episodes[1].id, 'Cancelled']]);
  const edit = { expected: rule, prePaddingSeconds: 40, postPaddingSeconds: 100, keepUpTo: 4, recordNewOnly: false,
    skipEpisodesInLibrary: false, recordAnyChannel: true };
  await recorder.editRecordingTimer(rule.id, true, edit);
  const refreshed = await recorder.listRecordingTimers();
  const current = refreshed.find(row => row.series && row.id === rule.id);
  assert.deepEqual([current.recordAnyChannel, current.recordNewOnly, current.skipEpisodesInLibrary, current.keepUpTo],
    [true, false, false, 4]);
  assert.deepEqual(occurrences(refreshed).map(row => [row.status, row.prePaddingSeconds, row.postPaddingSeconds]),
    [['New', 40, 100], ['New', 40, 100]]);
  await assert.rejects(recorder.editRecordingTimer(rule.id, true, { ...edit, keepUpTo: 7 }), /timer-changed/);
  await recorder.cancelRecordingTimer(rule.id, true, current);
  assert.deepEqual(await recorder.listRecordingTimers(), []);
  if (capture) await capture.verify(live.entries[0], recorder, embyChannels);
}

export async function verifyRecordingSettings(owner, read, initial, kind, verifyPaths) {
  const parent = await owner.loadAdminState('LiveTv');
  assert.ok(parent.pages.some(page => page.value === 'live-sources'));
  assert.ok(validateUiSchema(parent.schema).valid);
  const fields = parent.schema.sections.flatMap(section => section.fields);
  const locations = {}, restore = {};
  for (const id of ['RecordingPath', 'MovieRecordingPath', 'SeriesRecordingPath']) {
    const field = fields.find(entry => entry.id === id);
    assert.equal(field?.kind, kind === 'emby' ? 'select' : 'directory-picker');
    if (kind === 'emby' && id !== 'RecordingPath') {
      const option = field.options.find(choice => choice.label.includes(id === 'MovieRecordingPath' ? 'Movies' : 'Series'));
      assert.ok(option?.value.startsWith('folder:'));
      assert.equal(parent.values[id], 'auto');
      locations[id] = option.value;
      restore[id] = 'auto';
    }
  }
  assert.equal(fields.find(field => field.id === 'GuideDays')?.kind, 'select');
  assert.equal(parent.values.GuideDays, String(initial.GuideDays ?? 'auto'));
  const days = initial.GuideDays === 9 ? '10' : '9';
  const padding = { PrePaddingSeconds: 37, PostPaddingSeconds: 95 };
  const updated = await owner.saveAdminState({ GuideDays: days, ...padding, ...locations }, parent.baselineSnapshot);
  const stored = await read();
  for (const [id, value] of Object.entries(locations)) {
    assert.equal(stored[id.replace(/Path$/, 'FolderId')], value.slice(7));
    assert.equal(updated.values[id], value);
  }
  assert.equal(stored.GuideDays, Number(days));
  assert.equal(updated.values.GuideDays, days);
  for (const [key, value] of Object.entries(padding)) {
    assert.equal(stored[key], value);
    assert.equal(updated.values[key], value);
  }
  assert.equal(stored.RecordingPostProcessorArguments, initial.RecordingPostProcessorArguments);
  assert.deepEqual(stored.MediaLocationsCreated, initial.MediaLocationsCreated);
  if (verifyPaths) await verifyPaths(true);
  const reset = await owner.saveAdminState({ GuideDays: 'auto', PrePaddingSeconds: initial.PrePaddingSeconds,
    PostPaddingSeconds: initial.PostPaddingSeconds, ...restore }, updated.baselineSnapshot);
  assert.equal(reset.values.GuideDays, 'auto');
  const cleared = await read();
  assert.equal(cleared.GuideDays ?? null, null);
  for (const id of Object.keys(restore)) {
    assert.equal(reset.values[id], 'auto');
    assert.equal(cleared[id.replace(/Path$/, 'FolderId')] ?? null, null);
  }
  if (verifyPaths) await verifyPaths(false);
  if (initial.GuideDays != null) await owner.saveAdminState({ GuideDays: String(initial.GuideDays) }, reset.baselineSnapshot);
}

export async function verifyLiveSources(owner, read, directory, serverDirectory, kind = 'mediamanager', competingMapping = false,
  recorder = owner, embyChannels, capture) {
  const playlist = 'controlled-source.m3u', guide = 'controlled-guide.xml';
  const file = name => serverDirectory.replace(/\/$/, '') + '/' + name;
  const initial = await read();
  assert.deepEqual(initial.TunerHosts, []);
  assert.deepEqual(initial.ListingProviders, []);
  const stream = capture?.url ?? 'http://127.0.0.1:1/original.ts';
  const channels = '#EXTM3U\n#EXTINF:-1 tvg-id="c1" tvg-chno="1",Local channel\n' + stream + '\n';
  await writeFile(join(directory, playlist), channels);
  const listings = recordingListings(kind === 'mediamanager');
  await writeFile(join(directory, guide), '<tv><channel id="c1"><display-name>Local channel</display-name></channel>' +
    '<channel id="c2"><display-name>Alternative guide</display-name></channel>' + listings.xml + '</tv>');
  await verifyRecordingSettings(owner, read, initial, kind);
  async function act(key, action, changes = {}) {
    const state = await owner.loadAdminState('live-sources');
    assert.ok(validateUiSchema(state.schema).valid);
    assert.doesNotMatch(JSON.stringify(state), /controlled-source|controlled-guide/);
    const section = state.schema.sections.find(group => group.id === key);
    assert.ok(section?.fields.some(field => field.id === action + ':' + key), key);
    if (changes.EnabledTuners) {
      const options = section.fields.find(field => field.id === key + ':EnabledTuners').options;
      assert.equal(options.length, 1);
      assert.notEqual(options[0].value, changes.EnabledTuners[0]);
      assert.ok(!JSON.stringify(state).includes(changes.EnabledTuners[0]));
      changes = { ...changes, EnabledTuners: [options[0].value] };
    }
    if (changes.useServerFile) {
      const field = key + ':serverFile';
      assert.equal(section.fields.find(entry => entry.id === field)?.kind, 'file-picker');
      assert.equal(await selectServerPath(owner, state, field, changes.serverFile, 'file'), changes.serverFile);
    }
    const draft = { ...state.values, ...Object.fromEntries(Object.entries(changes).map(([field, value]) => [key + ':' + field, value])) };
    const inputs = Object.fromEntries(section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, draft))
      .map(field => [field.id, draft[field.id]]));
    const result = await owner.performAdminAction(action + ':' + key, inputs, state.baselineSnapshot);
    assert.equal(result.outcome, 'completed', key);
  }
  await act('TunerHosts:m3u', 'save', { useServerFile: true, serverFile: file(playlist), FriendlyName: 'Test tuner', TunerCount: 2 });
  const [created] = (await read()).TunerHosts;
  assert.equal(created.TunerCount, 2);
  assert.equal(created.Url, file(playlist));
  await act('TunerHosts:0', 'save', { TunerCount: 3 });
  const [edited] = (await read()).TunerHosts;
  assert.equal(edited.Id, created.Id);
  assert.equal(edited.Url, created.Url);
  assert.equal(edited.TunerCount, 3);
  if (capture) {
    // A server-side file alone does not grant access to private network
    // addresses. Use the same tuner origin for the playlist and its stream.
    const url = capture.publish(channels);
    await act('TunerHosts:0', 'save', { Url: url });
    const [remote] = (await read()).TunerHosts;
    assert.deepEqual([remote.Id, remote.Url, remote.TunerCount], [edited.Id, url, 3]);
    assert.equal(remote.AllowStreamSharing, true);
  }
  await act('ListingProviders:xmltv', 'save', { useServerFile: true, serverFile: file(guide), EnableAllTuners: false, EnabledTuners: [edited.Id] });
  const [listing] = (await read()).ListingProviders;
  assert.deepEqual(listing.EnabledTuners, [edited.Id]);
  assert.equal(listing.Path, file(guide));
  await act('ListingProviders:0', 'save', { EnableAllTuners: true });
  const [updated] = (await read()).ListingProviders;
  assert.equal(updated.Id, listing.Id);
  assert.deepEqual(updated.EnabledTuners, []);
  assert.equal(updated.EnableAllTuners, true);
  assert.equal(updated.Path, listing.Path);
  if (kind !== 'emby') {
    if (kind === 'mediamanager') assert.ok(embyChannels?.liveTv);
    await verifyRecorder(recorder, listings.first, embyChannels, capture);
    const sources = await owner.loadAdminState('live-sources');
    const channels = await owner.loadAdminState(sources.pages.find(page => page.value.startsWith('live-map:')).value);
    assert.ok(validateUiSchema(channels.schema).valid);
    assert.equal(channels.pages.length, 1);
    const open = () => owner.loadAdminState(channels.pages[0].value);
    const select = (state, guideChannel) => owner.performAdminAction('mapChannel', { guideChannel }, state.baselineSnapshot);
    const mapping = await open();
    assert.ok(validateUiSchema(mapping.schema).valid);
    assert.equal(mapping.values.guideChannel, 'auto');
    const field = mapping.schema.sections[0].fields.find(field => field.id === 'guideChannel');
    const target = field.options.find(choice => choice.label.includes('Alternative guide')).value;
    if (competingMapping) {
      await assert.rejects(select(mapping, target), /configuration-changed/);
      assert.deepEqual((await read()).ListingProviders[0].ChannelMappings.map(pair => pair.Value), ['c2']);
      await assert.rejects(select(mapping, target), /configuration-changed/);
    } else await select(mapping, target);
    const changed = await open();
    assert.equal(changed.values.guideChannel, target);
    assert.match(changed.values.current, /Alternative guide/);
    await select(changed, target);
    assert.deepEqual((await read()).ListingProviders[0].ChannelMappings.map(pair => pair.Value), ['c2']);
    await select(await open(), 'auto');
    assert.deepEqual((await read()).ListingProviders[0].ChannelMappings, []);
    assert.equal((await open()).values.guideChannel, 'auto');
  }
  for (const manager of embyChannels ? [embyChannels.admin, owner] : []) {
    const sources = await manager.loadAdminState('live-sources');
    assert.ok(sources.pages.some(entry => entry.value === 'live-channels'));
    const inventory = await manager.loadAdminState('live-channels');
    assert.ok(validateUiSchema(inventory.schema).valid);
    assert.equal(inventory.pages.length, 1);
    const key = inventory.pages[0].value;
    const station = async () => {
      const row = await manager.loadAdminState(key);
      assert.ok(validateUiSchema(row.schema).valid);
      assert.doesNotMatch(JSON.stringify(row), /controlled-source|controlled-guide|127\.0\.0\.1|ManagementId/);
      return row;
    };
    const action = async (item, command, values = {}) => {
      const answer = await manager.performAdminAction(command, values, item.baselineSnapshot);
      assert.equal(answer.outcome, 'completed');
    };
    await action(await station(), 'disable');
    assert.deepEqual(await recorder.listChannels(), []);
    const disabled = await station();
    assert.equal(disabled.pages.length, 0);
    await action(disabled, 'enable');
    assert.equal((await recorder.listChannels()).length, 1);
    const map = async label => {
      const choices = await manager.loadAdminState((await station()).pages[0].value);
      const field = choices.schema.sections[0].fields.find(item => item.id === 'guideChannel');
      const option = field.options.find(choice => choice.label === label);
      await action(choices, 'mapChannel', { guideChannel: option.value });
      assert.equal((await station()).values.current, label);
    };
    await map('Alternative guide');
    assert.deepEqual((await read()).ListingProviders[0].ChannelMappings.map(pair => pair.Value), ['c2']);
    await action(await station(), 'unmap');
    assert.deepEqual((await read()).ListingProviders[0].ChannelMappings, []);
    await map('Local channel');
  }
  await act('ListingProviders:0', 'remove');
  assert.deepEqual((await read()).ListingProviders, []);
  await act('TunerHosts:0', 'remove');
  assert.deepEqual((await read()).TunerHosts, []);
}

export async function verifyEmbyEncoding(owner, read, restore, folder, backend) {
  const before = await read();
  const view = await owner.loadAdminState('encoding');
  assert.equal(view.pages.some(page => page.value === 'encoding-video'), backend !== 'generic');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(Object.keys(view.baselineSnapshot), ['revision']);
  const fields = view.schema.sections.flatMap(section => section.fields);
  assert.equal(fields.find(field => field.id === 'TranscodingTempPath').kind, 'directory-picker');
  assert.equal(fields.find(field => field.id === 'DownMixAudioBoost').step, 0.1);
  assert.equal(view.values.EnableThrottling, before.EnableThrottling);
  assert.equal(typeof view.values.EnableThrottling, 'boolean');
  assert.ok(!Object.hasOwn(view.values, 'CodecConfigurations'));
  await assert.rejects(owner.saveAdminState({ CodecConfigurations: [] }, view.baselineSnapshot), /forbidden/);
  await assert.rejects(owner.saveAdminState({ DownMixAudioBoost: 1.05 }, view.baselineSnapshot), /invalid-setting/);
  const TranscodingTempPath = await selectServerPath(owner, view, 'TranscodingTempPath', folder);
  try {
    const saved = await owner.saveAdminState({ EnableThrottling: !before.EnableThrottling, TranscodingTempPath }, view.baselineSnapshot);
    assert.equal(saved.values.EnableThrottling, !before.EnableThrottling);
    const updated = await read();
    assert.equal(updated.TranscodingTempPath, TranscodingTempPath);
    assert.equal(updated.EnableThrottling, !before.EnableThrottling);
    assert.deepEqual(updated.CodecConfigurations, before.CodecConfigurations);
    assert.equal(updated.HardwareAccelerationMode, before.HardwareAccelerationMode);
    await assert.rejects(owner.saveAdminState({ EnableThrottling: before.EnableThrottling }, view.baselineSnapshot), /configuration-changed/);
    const current = await owner.loadAdminState('encoding');
    await owner.saveAdminState({ EnableThrottling: before.EnableThrottling, TranscodingTempPath: '' }, current.baselineSnapshot);
    const cleared = await read();
    assert.equal(cleared.EnableThrottling, before.EnableThrottling);
    assert.equal(cleared.TranscodingTempPath ?? '', '');
    if (backend === 'generic') {
      assert.ok(view.pages.some(page => page.value.startsWith('ui:')));
      await assert.rejects(owner.loadAdminState('encoding-video'), /forbidden/);
      assert.deepEqual(cleared.CodecConfigurations, before.CodecConfigurations);
      assert.equal(cleared.HardwareAccelerationMode, before.HardwareAccelerationMode);
      assert.ok(view.pages.some(page => page.value === 'encoder-output'));
      const output = await owner.loadAdminState('encoder-output');
      assert.ok(validateUiSchema(output.schema).valid);
      assert.equal(output.values.maxWidth, String(cleared.TranscodingMaxWidth));
      assert.equal(output.values.av1, cleared.EnableAV1Conversions);
      assert.equal(output.values.toneImages, cleared.EnableToneMapForImageExtraction);
      const formats = ['TonemapHdr10', 'TonemapHdr10Plus', 'TonemapHdrDovi', 'TonemapHdrHlg'];
      assert.deepEqual(output.values.toneFormats, formats.filter(key => !cleared.DisabledToneMappingFormats.includes(key)));
      const edits = { maxWidth: output.values.maxWidth === '1920' ? '1280' : '1920', av1: !output.values.av1,
        toneFormats: formats.slice(1), toneImages: !output.values.toneImages };
      const saved = await owner.saveAdminState(edits, output.baselineSnapshot);
      for (const [id, value] of Object.entries(edits)) assert.deepEqual(saved.values[id], value, id);
      const actual = await read();
      assert.equal(actual.TranscodingMaxWidth, Number(edits.maxWidth));
      assert.equal(actual.EnableAV1Conversions, edits.av1);
      assert.equal(actual.EnableToneMapForImageExtraction, edits.toneImages);
      assert.deepEqual(actual.DisabledToneMappingFormats, [...cleared.DisabledToneMappingFormats.filter(key => !formats.includes(key)), formats[0]]);
      assert.equal(actual.HardwareAccelerationMode, before.HardwareAccelerationMode);
      return;
    }
    const video = await owner.loadAdminState('encoding-video');
    assert.ok(validateUiSchema(video.schema).valid);
    assert.deepEqual(Object.keys(video.baselineSnapshot), ['revision']);
    assert.equal(video.values.mode, ['off', 'auto', 'manual'][before.HardwareAccelerationMode]);
    assert.ok(!JSON.stringify(video).includes('CodecConfigurations'));
    await assert.rejects(owner.saveAdminState({ CodecConfigurations: [] }, video.baselineSnapshot), /forbidden/);
    if (backend === 'mediamanager') {
      // The compatibility API cannot configure a backend or impose a server-wide maximum width.
      assert.deepEqual(video.editableFields, []);
      await assert.rejects(owner.saveAdminState({ maxWidth: '1920' }, video.baselineSnapshot), /forbidden/);
    } else {
      assert.equal(backend, 'emby');
      assert.equal(video.values.maxWidth, String(cleared.TranscodingMaxWidth));
      assert.equal(video.values.extractFonts, cleared.EnableOnTheFlyAttachmentExtraction);
      const maxWidth = cleared.TranscodingMaxWidth === 1920 ? '1280' : '1920';
      const extractFonts = !cleared.EnableOnTheFlyAttachmentExtraction;
      const savedVideo = await owner.saveAdminState({ maxWidth, extractFonts }, video.baselineSnapshot);
      assert.equal(savedVideo.values.maxWidth, maxWidth);
      assert.equal(savedVideo.values.extractFonts, extractFonts);
      const applied = await read();
      assert.equal(applied.TranscodingMaxWidth, Number(maxWidth));
      assert.equal(applied.EnableOnTheFlyAttachmentExtraction, extractFonts);
      for (const key of ['CodecConfigurations', 'HardwareAccelerationMode', 'EnableThrottling', 'DownMixAudioBoost']) {
        assert.deepEqual(applied[key], cleared[key], key);
      }
    }
  } finally {
    // Undefined properties disappear from a JSON patch. Explicitly reset a
    // previously unconfigured directory even if the assertions above fail.
    await restore({ ...before, TranscodingTempPath: before.TranscodingTempPath ?? null });
    const current = await read();
    assert.equal(current.EnableThrottling, before.EnableThrottling);
    assert.equal(current.TranscodingTempPath ?? '', before.TranscodingTempPath ?? '');
    if (backend === 'generic') for (const key of ['TranscodingMaxWidth', 'EnableAV1Conversions', 'EnableToneMapForImageExtraction', 'DisabledToneMappingFormats']) {
      assert.deepEqual(current[key], before[key], key);
    }
    assert.equal(current.TranscodingMaxWidth, before.TranscodingMaxWidth);
    assert.equal(current.EnableOnTheFlyAttachmentExtraction, before.EnableOnTheFlyAttachmentExtraction);
  }
}

async function verifySharedViewing(host, viewer, name, movieId) {
  const sessions = await host.loadAdminState('sessions');
  const local = sessions.pages?.filter(row => row.label.includes('This device'));
  assert.equal(local?.length, 1, 'Expected exactly one current device for shared viewing');
  const list = () => host.loadAdminState(local[0].value);
  const open = async command => {
    const group = await list();
    assert.ok(validateUiSchema(group.schema).valid);
    const link = group.pages.find(row => row.label === (command === 'addViewer' ? 'Add viewer' : 'Remove viewer') + ' · ' + name);
    assert.ok(link);
    const choice = await host.loadAdminState(link.value);
    assert.ok(validateUiSchema(choice.schema).valid);
    assert.deepEqual(Object.keys(choice.baselineSnapshot).sort(), ['page', 'revision']);
    const action = choice.schema.sections[0].fields.find(field => field.id === command);
    assert.ok(action.confirmMessage.includes(name));
    const submit = () => host.performAdminAction(command, {}, choice.baselineSnapshot);
    assert.equal((await submit()).outcome, 'completed');
    await assert.rejects(submit(), /configuration-changed/);
  };
  const played = async source => (await source.details(movieId)).played;
  assert.equal(await played(viewer), false);
  assert.equal(await played(host), false);
  await open('addViewer');
  try {
    assert.equal((await list()).values.viewers, name);
    await host.setPlayed(movieId, true);
    assert.equal(await played(host), true);
    assert.equal(await played(viewer), true);
  } finally { await open('removeViewer'); }
  assert.equal((await list()).values.viewers, 'None');
  await host.setPlayed(movieId, false);
  assert.equal(await played(host), false);
  assert.equal(await played(viewer), true, 'Leaving a session must not erase the other account’s history');
  await viewer.setPlayed(movieId, false);
  assert.equal(await played(viewer), false);
}

async function verifyPersonalViewing(manager, accountPage, viewer, shared, kind) {
  const flag = 'policy.EnableRemoteControlOfOtherUsers', lyric = 'policy.EnableLyricManagement';
  const original = (await manager.loadAdminState(accountPage)).values[flag];
  assert.equal(typeof original, 'boolean');
  async function allow(value) {
    const form = await manager.loadAdminState(accountPage);
    if (form.values[flag] === value) return;
    const fields = { [flag]: value, ...(form.values[lyric] === 'choose' && { [lyric]: 'deny' }) };
    const after = await manager.saveAdminState(fields, form.baselineSnapshot);
    assert.equal(after.values[flag], value);
  }
  const { movieId } = shared;
  const profile = await viewer.loadAccountState();
  assert.deepEqual(profile.pages.map(link => link.value), ['watch-together']);
  const { receiver, device, socket } = await connectReceiver({ ...shared.receiver, kind });
  const locate = async () => {
    const page = await viewer.loadAccountState(profile.pages[0].value);
    assert.ok(validateUiSchema(page.schema).valid);
    return page.pages.find(link => link.label.includes(device));
  };
  const act = async command => {
    const deadline = AbortSignal.timeout(10_000);
    let target;
    while (!(target = await locate())) await delay(80, undefined, { signal: deadline });
    const form = await viewer.loadAccountState(target.value);
    assert.ok(validateUiSchema(form.schema).valid);
    assert.deepEqual(Object.keys(form.baselineSnapshot), ['revision']);
    const action = form.schema.sections.flatMap(section => section.fields).find(field => field.id === command);
    assert.ok(action?.confirmMessage.includes(device));
    const submit = () => viewer.performAccountAction(command, {}, form.baselineSnapshot);
    assert.equal((await submit()).outcome, 'completed');
    await assert.rejects(submit(), /configuration-changed/);
  };
  try {
    await receiver.setPlaybackReceiver(true, { volume: true });
    await allow(false);
    assert.equal(await locate(), undefined);
    await allow(true);
    await act('addViewer');
    try {
      await receiver.setPlayed(movieId, true);
      assert.equal((await viewer.details(movieId)).played, true);
      // Leaving must still work when membership is the final control grant.
      if (kind === 'mediamanager') await allow(false);
    } finally { await act('removeViewer'); }
    if (kind === 'mediamanager') assert.equal(await locate(), undefined);
    await receiver.setPlayed(movieId, false);
    assert.equal((await viewer.details(movieId)).played, true);
    await viewer.setPlayed(movieId, false);
    assert.equal((await viewer.details(movieId)).played, false);
  } finally {
    socket.close();
    try { await receiver.signOut(); } finally { await allow(original); }
  }
}

export async function verifyAccountOperations(session, address, connect, kind, version, beginDeviceSignIn, shared) {
  const initialPassword = kind !== 'emby';
  const adminOnly = kind === 'jellyfin' && Number(version.split('.')[0]) >= 13;
  const name = 'Test reader ' + randomUUID().slice(0, 8);
  const renamed = name + ' renamed';
  const password = randomUUID();
  const replacement = randomUUID();
  async function view(page) {
    const state = await session.loadAdminState(page);
    assert.ok(validateUiSchema(state.schema).valid, 'Invalid account form');
    for (const secret of [password, replacement]) assert.ok(!JSON.stringify(state).includes(secret), 'Password must not appear in the admin snapshot');
    return state;
  }
  async function perform(state, id, fields) {
    const result = await session.performAdminAction(id, fields, state.baselineSnapshot);
    assert.equal(result.outcome, 'completed', result.message);
  }
  const overview = await view('system');
  assert.ok(String(overview.values.server).includes(session.serverId), 'The dashboard must belong to this server');
  const activity = await view('activity');
  assert.ok(activity.schema.sections[0].fields.length > 0);
  const advanced = kind === 'mediamanager' || kind === 'jellyfin' && Number(version.split('.')[0]) >= 12;
  assert.equal(activity.query.section, 'filters');
  assert.equal(Object.hasOwn(activity.values, 'MinDate'), kind !== 'emby');
  assert.equal(Object.hasOwn(activity.values, 'Order'), advanced);
  const filtered = await session.loadAdminState('activity', undefined, undefined, undefined, {
    HasUserId: 'true', ...(kind !== 'emby' && { MinDate: '2099-12-31' }),
    ...(advanced && { Order: [{ by: 'LogSeverity', direction: 'Ascending' }, { by: 'DateCreated', direction: 'Descending' }] }),
  });
  assert.equal(filtered.values.HasUserId, 'true');
  if (kind !== 'emby') assert.equal(filtered.schema.sections[0].fields[0].id, 'empty');
  for (const page of ['sessions', 'devices']) {
    const clients = await view(page);
    assert.ok(clients.schema.sections.some(section => section.fields.some(field =>
      field.kind === 'status-card' && field.id !== 'empty')), page);
  }
  // The upstream editor invalidates the previous revision whenever another page opens.
  const application = 'Reader ' + randomUUID().slice(0, 8);
  await perform(await view('keys'), 'createKey', { application });
  const created = await view('keys');
  const keySection = created.schema.sections.find(section => section.title === application);
  assert.ok(keySection, 'Missing the application created by this run');
  const field = prefix => keySection.fields.find(entry => entry.id.startsWith(prefix)).id;
  const disclosed = await session.performAdminAction(field('revealKey:'), {}, created.baselineSnapshot);
  assert.ok(typeof disclosed.secret === 'string' && disclosed.secret.length > 0);
  assert.ok(!JSON.stringify(created).includes(disclosed.secret), 'A snapshot must not include keys');
  const latest = await view('keys');
  const revoke = latest.schema.sections.find(section => section.title === application).fields.find(entry => entry.id.startsWith('revokeKey:'));
  await perform(latest, revoke.id, {});
  assert.ok(!(await view('keys')).schema.sections.some(section => section.title === application));
  const users = await view('users');
  assert.equal(Object.hasOwn(users.values, 'initialPassword'), initialPassword);
  await perform(users, 'createUser', { newUsername: name, ...(initialPassword && { initialPassword: password }) });
  const added = (await view('users')).pages.find(entry => entry.label === name);
  assert.ok(added);
  const id = added.value.slice(5);
  // UserDto.HasPassword defaults to true even after a reset on some servers.
  function signIn(username, password, deviceId = randomUUID()) {
    return connect({ address, username, password }, {
      locale: 'en-US', appVersion: '1', deviceId,
      storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'account-check'),
    });
  }
  async function checkLogin(username, password) {
    const user = await signIn(username, password);
    try { assert.equal(user.userId, id); }
    finally { await user.signOut(); }
  }
  await checkLogin(name, initialPassword ? password : '');
  if (kind !== 'emby') {
    const viewer = await signIn(name, password);
    try {
      await verifySharedViewing(shared.host, viewer, name, shared.movieId);
      await verifyPersonalViewing(session, added.value, viewer, shared, kind);
    }
    finally { await viewer.signOut(); }
  } else assert.ok(!(await view('sessions')).pages?.some(row => row.value.startsWith('viewers:')));
  const pairingForm = await view(added.value);
  const approval = pairingForm.schema.sections.find(section => section.id === 'deviceApproval');
  if (kind === 'emby') assert.equal(approval, undefined);
  else {
    assert.ok(approval);
    assert.equal(approval.fields.find(field => field.id === 'signInCode').kind, 'secret');
    assert.ok(approval.fields.find(field => field.id === 'approveAccountSignIn').confirmMessage.includes(name));
    const storage = createScopedStorage(createMemoryBackend(), 'source-' + kind, 'account-pairing');
    const signal = AbortSignal.timeout(30000);
    const challenge = await beginDeviceSignIn({ address }, { locale: 'en-US', appVersion: '1', deviceId: randomUUID(), storage, signal });
    try {
      assert.equal(await challenge.poll(signal), undefined);
      const code = challenge.code.slice(0, 3) + ' ' + challenge.code.slice(3);
      const result = await session.performAdminAction('approveAccountSignIn', { signInCode: code }, pairingForm.baselineSnapshot,
        { id: randomUUID(), signal });
      assert.equal(result.outcome, 'completed', result.message);
      assert.ok(!JSON.stringify(result).includes(challenge.code));
      const paired = await challenge.poll(signal);
      assert.ok(paired);
      try {
        assert.equal(paired.userId, id);
        assert.equal(paired.serverId, session.serverId);
        assert.equal(paired.accountKind, 'user');
        await paired.browseMovies('', 0);
      } finally { await paired.signOut(); }
      assert.equal((await view(added.value)).values.signInCode, '');
    } finally { await challenge.dispose(); }
  }
  const screen = randomUUID(), alias = 'Reading room ' + screen.slice(0, 6);
  const inspectDevice = async (directoryOnly = false) => {
    let form = await view('devices');
    const options = form.pages?.find(link => link.label.endsWith(' · ' + screen));
    if (options && !directoryOnly) form = await view(options.value);
    const entries = form.schema.sections.filter(section => section.fields.some(field => field.kind === 'status-card'
      && String(form.values[field.id]).split('\n')[0] === screen));
    assert.ok(entries.length <= 1, 'Expected one registration per test device');
    const [section] = entries;
    if (!section) return;
    const field = prefix => section.fields.find(item => item.id.startsWith(prefix))?.id;
    return { title: section.title, custom: field('name:') && form.values[field('name:')],
      rename: label => perform(form, field('renameDevice:'), { [field('name:')]: label }),
      remove: () => perform(form, field('removeDevice:'), {}) };
  };
  const pw = initialPassword ? password : '';
  let temporary = await signIn(name, pw, screen);
  try {
    await temporary.browseMovies('', 0);
    const registered = await inspectDevice();
    assert.ok(registered, kind + ' did not list the newly authenticated device');
    assert.equal(registered.custom, '');
    await registered.rename(alias);
    const named = await inspectDevice();
    assert.equal(named.title, alias);
    assert.equal(named.custom, alias);
    await named.rename('');
    const cleared = await inspectDevice();
    assert.equal(cleared.title, registered.title);
    assert.equal(cleared.custom, '');
    if (kind === 'mediamanager') {
      temporary = await signIn(name, pw, screen);
      await assert.rejects(cleared.remove(), /configuration-changed/);
      await temporary.browseMovies('', 0);
    }
    const latest = await inspectDevice(true);
    await latest.remove();
    assert.equal(await inspectDevice(), undefined);
    await assert.rejects(temporary.browseMovies('', 0), /unauthorized/);
    assert.ok(String((await view('system')).values.server).includes(session.serverId));
  } finally { await temporary.signOut(); }
  const preferences = await view(added.value);
  const audio = 'preferences.AudioLanguagePreference', subtitle = 'preferences.SubtitleLanguagePreference';
  const english = kind === 'emby' ? 'en' : 'eng', japanese = kind === 'emby' ? 'ja' : 'jpn';
  const ranked = kind === 'emby';
  const rewind = ranked && version.localeCompare('4.11.0.5', 'en', { numeric: true }) >= 0;
  const codes = (...values) => ranked ? values : values[0] ?? '';
  for (const [key, code] of [[audio, english], [subtitle, japanese]]) {
    const option = preferences.schema.sections.flatMap(row => row.fields).find(row => row.id === key);
    assert.equal(option?.kind, ranked ? 'multiselect' : 'select', kind + ' must offer track language choices for ' + key);
    assert.equal(!!option.ordered, ranked);
    assert.ok(option.options.some(row => row.value === code));
  }
  const assigned = await session.saveAdminState({ [audio]: codes(english, japanese), [subtitle]: codes(japanese, english) }, preferences.baselineSnapshot);
  assert.deepEqual(assigned.values[audio], codes(english, japanese));
  assert.deepEqual(assigned.values[subtitle], codes(japanese, english));
  const listener = await signIn(name, initialPassword ? password : '');
  try {
    const model = await listener.presentation({ television: false });
    assert.equal(model.settings.audioLanguage, english);
    assert.equal(model.settings.subtitleLanguage, japanese);
    assert.equal(model.libraryOrganizationReadOnly === true, adminOnly);
    for (const field of ['audioLanguage', 'subtitleLanguage', 'subtitleMode', 'playDefaultAudio']) {
      assert.equal(model.readOnlySettings?.includes(field) === true, adminOnly);
    }
    const editor = await listener.homeEditor(model.revision);
    assert.deepEqual(editor.readOnlySettings, model.readOnlySettings);
    assert.equal(editor.libraryOrganizationReadOnly, model.libraryOrganizationReadOnly);
    assert.ok(editor.trackLanguages.audioLanguage.some(row => row.value === japanese));
    if (ranked) {
      assert.deepEqual(model.settings.audioLanguageFallbacks, [japanese]);
      assert.deepEqual(model.settings.subtitleLanguageFallbacks, [english]);
      assert.ok(editor.subtitleModes.includes('HearingImpaired'));
      assert.equal(typeof model.settings.showSubtitlesOnSkipBack, rewind ? 'boolean' : 'undefined');
      if (!rewind) await assert.rejects(listener.updatePresentation(model.revision,
        { settings: { showSubtitlesOnSkipBack: true } }), /unsupported/);
    }
    const change = () => listener.updatePresentation(model.revision, { settings: { audioLanguage: japanese, subtitleLanguage: english,
      ...ranked && { audioLanguageFallbacks: [english], subtitleLanguageFallbacks: [japanese],
        ...rewind && { showSubtitlesOnSkipBack: true }, subtitleMode: 'HearingImpaired' } } });
    if (adminOnly) {
      assert.ok(editor.readOnlySettings.includes('audioLanguage') && editor.readOnlySettings.includes('subtitleLanguage'));
      assert.equal(editor.libraryOrganizationReadOnly, true);
      await assert.rejects(change(), /forbidden/);
      const untouched = await view(added.value);
      assert.equal(untouched.values[audio], english);
      assert.equal(untouched.values[subtitle], japanese);
      await session.saveAdminState({ [audio]: japanese, [subtitle]: english }, untouched.baselineSnapshot);
    }
    const changed = adminOnly ? await listener.presentation({ television: false }) : await change();
    assert.equal(changed.settings.audioLanguage, japanese);
    assert.equal(changed.settings.subtitleLanguage, english);
  } finally { await listener.signOut(); }
  const reread = await view(added.value);
  assert.deepEqual(reread.values[audio], codes(japanese, english));
  assert.deepEqual(reread.values[subtitle], codes(english, japanese));
  if (ranked) {
    assert.equal(reread.values['preferences.SubtitleMode'], 'HearingImpaired');
    assert.equal(reread.values['preferences.ShowSubtitlesOnSkipBack'], rewind ? true : undefined);
  }
  const any = await session.saveAdminState({ [audio]: codes(), [subtitle]: codes() }, reread.baselineSnapshot);
  assert.deepEqual(any.values[audio], codes());
  assert.deepEqual(any.values[subtitle], codes());
  const policy = await session.loadAdminState(added.value, 'form', 'en-US');
  assert.ok(validateUiSchema(policy.schema).valid);
  const schedule = 'policy.AccessSchedules', tags = 'policy.BlockedTags', unrated = 'policy.BlockUnratedItems';
  const lyric = 'policy.EnableLyricManagement';
  const permissions = policy.values[lyric] === 'choose' ? { [lyric]: 'deny' } : {};
  const fields = policy.schema.sections.find(group => group.id === 'policy.').fields;
  const subtitles = fields.find(field => field.id === 'policy.EnableSubtitleManagement');
  if (kind !== 'emby' && subtitles) {
    assert.equal(subtitles.kind, 'switch');
    assert.equal(subtitles.label, 'Allow subtitle uploads and downloads');
    assert.equal(subtitles.labelKey, undefined);
  }
  assert.equal(fields.find(field => field.id === schedule).kind, 'record-list');
  assert.equal(fields.find(field => field.id === tags).kind, 'record-list');
  assert.equal(fields.find(field => field.id === unrated).kind, 'multiselect');
  const maximum = 'policy.MaxParentalRating';
  const rating = fields.find(field => field.id === maximum);
  assert.equal(rating?.kind, 'select', 'The account must offer the current server rating catalog');
  assert.equal(policy.values[maximum], 'none');
  assert.ok(!fields.some(field => field.id === 'policy.MaxParentalSubRating'));
  const level = rating.options.find(option => /^rating\.[1-9]/.test(option.value));
  assert.ok(level?.label);
  for (const provider of ['AuthenticationProviderId', 'PasswordResetProviderId']) {
    const field = fields.find(field => field.id === 'policy.' + provider);
    if (kind === 'emby' && provider === 'PasswordResetProviderId') assert.ok(!field);
    else assert.ok(['select', 'status-card'].includes(field?.kind), 'No catalog for ' + provider);
  }
  const selected = { row: '', day: 'Monday', start: '8.5', end: '19' };
  const scheduled = await session.saveAdminState({ ...permissions, [schedule]: [selected], [tags]: [{ tag: 'evening' }],
    [maximum]: level.value, [unrated]: ['Movie'] }, policy.baselineSnapshot);
  assert.equal(scheduled.values[maximum], level.value);
  assert.deepEqual(scheduled.values[schedule], [{ ...selected, row: 'row.0' }]);
  assert.deepEqual(scheduled.values[tags], [{ tag: 'evening' }]);
  assert.deepEqual(scheduled.values[unrated], ['Movie']);
  const cleared = await session.saveAdminState({ ...permissions, [schedule]: [], [tags]: [], [unrated]: [], [maximum]: 'none' }, scheduled.baselineSnapshot);
  assert.equal(cleared.values[maximum], 'none');
  for (const id of [schedule, tags, unrated]) assert.deepEqual(cleared.values[id], []);
  const folders = 'policy.EnabledFolders', deletion = 'policy.EnableContentDeletionFromFolders', devices = 'policy.EnabledDevices';
  const grants = cleared.schema.sections.find(group => group.id === 'policy.').fields;
  const options = id => {
    const field = grants.find(field => field.id === id);
    assert.equal(field?.kind, 'multiselect', kind + ' must provide named choices for ' + id);
    return field.options;
  };
  const movies = options(folders).find(row => row.label === 'Movies');
  const remove = options(deletion).find(row => row.label === 'Movies');
  const [device] = options(devices);
  assert.ok(movies && remove && device?.label);
  assert.match(device.value, /^entry\.[0-9]+$/);
  const limited = await session.saveAdminState({ ...permissions, 'policy.EnableAllFolders': false, [folders]: [movies.value],
    'policy.EnableContentDeletion': false, [deletion]: [remove.value],
    'policy.EnableAllDevices': false, [devices]: [device.value] }, cleared.baselineSnapshot);
  assert.deepEqual(limited.values[folders], [movies.value]);
  assert.deepEqual(limited.values[deletion], [remove.value]);
  assert.deepEqual(limited.values[devices], [device.value]);
  assert.equal(limited.values['policy.EnableAllDevices'], false);
  const restricted = await session.saveAdminState({ ...permissions, [devices]: [], 'policy.EnableAllDevices': true,
    [deletion]: [] }, limited.baselineSnapshot);
  assert.deepEqual(restricted.values[devices], []);
  assert.deepEqual(restricted.values[deletion], []);
  const viewer = await signIn(name, initialPassword ? password : '');
  try {
    const { library } = await viewer.presentation({ television: false });
    assert.ok(library.views.some(view => view.name === 'Movies'));
    assert.ok(!library.views.some(view => ['Music', 'Delegated', 'Series', 'Pictures'].includes(view.name)));
  } finally { await viewer.signOut(); }
  const stats = await view('counts');
  assert.ok(Number(stats.values['counts:MovieCount']) > 0);
  const accountPage = stats.pages.find(row => row.label === name);
  assert.ok(accountPage);
  const visible = await view(accountPage.value);
  assert.ok(Number(visible.values['counts:MovieCount']) > 0);
  assert.equal(visible.values['counts:EpisodeCount'], '0');
  if (kind === 'emby') {
    assert.ok(!Object.hasOwn(stats.values, 'counts:ItemCount'));
    assert.ok(!Object.hasOwn(visible.values, 'counts:ItemCount'));
    assert.ok(!Object.hasOwn(visible.values, 'favorites:MovieCount'));
  } else {
    assert.equal(visible.values['favorites:MovieCount'], '0');
    assert.ok(Number(stats.values['counts:EpisodeCount']) > 0);
  }
  const review = await view(added.value);
  assert.deepEqual(review.values[folders], [movies.value]);
  const unrestricted = await session.saveAdminState({ ...permissions, [folders]: [], 'policy.EnableAllFolders': true }, review.baselineSnapshot);
  assert.deepEqual(unrestricted.values[folders], []);
  assert.equal(unrestricted.values['policy.EnableAllFolders'], true);
  await checkLogin(name, initialPassword ? password : '');
  const pictureFields = state => state.schema.sections.find(row => row.id === 'profileImage').fields;
  const [red, blue] = artworkSamples();
  for (const [file, color] of [[red, 'red'], [blue, 'blue']]) {
    const before = await view(added.value);
    const upload = pictureFields(before).find(field => field.id === 'uploadProfileImage');
    assert.equal(upload.attachment, 'image');
    assert.equal(pictureFields(before).some(row => row.kind === 'image-preview'), color === 'blue');
    await perform(before, upload.id, { [upload.id]: 'data:image/png;base64,' + file.toString('base64') });
    const fresh = await view(added.value);
    assert.ok(!JSON.stringify(fresh).includes('data:image/'));
    const field = pictureFields(fresh).find(row => row.kind === 'image-preview');
    assert.ok(field);
    const picture = await session.readAdminImage(fresh.baselineSnapshot, field.id);
    assert.ok(validImageAttachment(picture));
    await assertArtwork(await fetch(picture), color);
  }
  await perform(await view(added.value), 'deleteProfileImage', {});
  const account = await view(added.value);
  assert.deepEqual(pictureFields(account).map(row => row.id), ['uploadProfileImage']);
  await perform(account, 'renameUser', { accountName: renamed });
  const changed = await view(added.value);
  assert.equal(changed.values.accountName, renamed);
  await perform(changed, 'changePassword', { newPassword: replacement, repeatPassword: replacement });
  await verifyAccountNotifications(kind, version, address, renamed, replacement, async update => {
    const state = await view(added.value);
    if (typeof update === 'string') return perform(state, 'renameUser', { accountName: update });
    if (typeof update === 'object' && 'library' in update) {
      const field = state.schema.sections.flatMap(group => group.fields).find(field => field.id === folders);
      const selected = update.library ? [field.options.find(option => option.label === update.library).value] : [];
      const saved = await session.saveAdminState({ ...(state.values[lyric] === 'choose' ? { [lyric]: 'deny' } : {}),
        'policy.EnableAllFolders': !update.library, [folders]: selected }, state.baselineSnapshot);
      assert.equal(saved.values['policy.EnableAllFolders'], !update.library);
      assert.deepEqual(saved.values[folders], selected);
      return;
    }
    const [field, value] = typeof update === 'boolean' ? ['policy.IsAdministrator', update] :
      'playback' in update ? ['policy.EnableMediaPlayback', update.playback] : ['policy.IsDisabled', update.disabled];
    assert.equal(typeof state.values[field], 'boolean', field);
    const grants = { ...(state.values[lyric] === 'choose' ? { [lyric]: 'deny' } : {}), [field]: value };
    const applied = await session.saveAdminState(grants, state.baselineSnapshot);
    assert.equal(applied.values[field], value);
  });
  const personal = await signIn(renamed, replacement);
  const next = randomUUID();
  try {
    assert.equal(personal.userId, id);
    async function profile() {
      const state = await personal.loadAccountState();
      assert.ok(validateUiSchema(state.schema).valid);
      assert.deepEqual(Object.keys(state.baselineSnapshot), ['revision']);
      assert.deepEqual(state.pages?.map(link => link.value), kind === 'emby' ? undefined : ['watch-together']);
      assert.equal(state.values.accountName, undefined);
      for (const secret of [replacement, next]) assert.ok(!JSON.stringify(state).includes(secret));
      return state;
    }
    async function change(state, action, fields) {
      const result = await personal.performAccountAction(action, fields, state.baselineSnapshot);
      assert.equal(result.outcome, 'completed', result.message);
      await assert.rejects(personal.performAccountAction(action, fields, state.baselineSnapshot), /configuration-changed/);
    }
    const own = await profile();
    await assert.rejects(personal.performAccountAction('renameUser', { accountName: name }, own.baselineSnapshot), /forbidden/);
    if (adminOnly) {
      assert.equal(own.values.viewer, renamed);
      assert.ok(own.schema.sections.every(group => group.fields.every(field => field.kind === 'status-card')));
      await assert.rejects(change(own, 'uploadProfileImage', { uploadProfileImage: 'data:image/png;base64,' + red.toString('base64') }), /forbidden/);
      await assert.rejects(change(own, 'changePassword', { currentPassword: replacement, newPassword: next, repeatPassword: next }), /forbidden/);
      await checkLogin(renamed, replacement);
      await perform(await view(added.value), 'changePassword', { newPassword: next, repeatPassword: next });
    } else {
      await change(own, 'uploadProfileImage', { uploadProfileImage: 'data:image/png;base64,' + red.toString('base64') });
      const picture = await profile();
      const preview = await personal.readAccountImage(picture.baselineSnapshot, 'previewProfileImage');
      await assertArtwork(await fetch(preview), 'red');
      await change(picture, 'deleteProfileImage', {});
      const history = (await profile()).schema.sections.find(section => section.id === 'history');
      const actions = kind === 'jellyfin' ? [] : ['clearAudioSelections', 'clearSubtitleSelections'];
      const [major, minor, patch, build] = (version ?? '').split('.').map(Number);
      const recent = kind === 'mediamanager' || kind === 'emby' && (major > 4 || major === 4 && (minor > 10 || minor === 10 && (patch > 0 || build >= 5)));
      if (recent) actions.push('clearRecentSearches');
      assert.deepEqual(history?.fields.map(field => field.id) ?? [], actions);
      const managedHistory = (await view(added.value)).schema.sections.find(section => section.id === 'history');
      assert.deepEqual(managedHistory?.fields.map(field => field.id) ?? [], actions);
      for (const field of managedHistory?.fields ?? []) assert.ok(field.confirmMessage.includes(renamed));
      async function clearAsAdministrator(action) {
        const managed = await view(added.value);
        await perform(managed, action, {});
        await assert.rejects(session.performAdminAction(action, {}, managed.baselineSnapshot), /configuration-changed|forbidden/);
      }
      for (const action of actions) {
        if (action !== 'clearRecentSearches') {
          await change(await profile(), action, {});
          await clearAsAdministrator(action);
          continue;
        }
        if (kind === 'mediamanager') {
          // MediaManager advertises Emby 4.9.5. Its compatibility API can carry
          // imported history, but that client version has no recent search UI.
          const storage = createScopedStorage(createMemoryBackend(), 'source-emby', 'search-history');
          const browser = await connectEmby({ address, username: renamed, password: replacement }, {
            locale: 'en-US', appVersion: '1', deviceId: randomUUID(), storage,
          });
          try {
            assert.equal(browser.userId, id);
            const { revision, search } = await browser.presentation({ television: false });
            assert.equal(search.empty, 'none');
            await assert.rejects(browser.clearSearchHistory(revision, 'unavailable'), /forbidden/);
            const [movie] = (await browser.browseMovies('', 0)).entries;
            const { login } = JSON.parse(await storage.get('session'));
            const headers = { Authorization: 'Emby Client="Emby Web", Token="' + login.AccessToken + '"', 'Content-Type': 'application/json' };
            const base = address + '/emby/Users/' + encodeURIComponent(id);
            async function readHistory() {
              const response = await fetch(base + '/Items?Recursive=true&IncludeItemTypes=Movie&WasSearched=true&SortBy=DateLastSearched',
                { headers, redirect: 'error' });
              assert.equal(response.status, 200);
              return (await response.json()).Items.map(item => item.Id);
            }
            for (const clear of [async () => change(await profile(), action, {}), () => clearAsAdministrator(action)]) {
              const response = await fetch(base + '/SearchedItems', { headers, redirect: 'error', method: 'POST',
                body: JSON.stringify({ Ids: [movie.id] }) });
              assert.equal(response.status, 204);
              assert.deepEqual(await readHistory(), [movie.id]);
              await clear();
              assert.deepEqual(await readHistory(), []);
            }
          } finally { await browser.signOut(); }
          continue;
        }
        const { revision, search } = await personal.presentation({ television: false });
        assert.equal(search.empty, 'recent');
        const [movie] = (await personal.browseMovies('', 0)).entries;
        const query = text => personal.searchCatalog(revision, { text, offset: 0, limit: 20 });
        const mark = async () => {
          assert.ok((await query(movie.title)).entries.some(row => row.id === movie.id));
          await personal.recordSearch(revision, [movie.id]);
          const history = await query('');
          assert.ok(history.entries.some(row => row.id === movie.id));
          assert.ok(history.historyRevision);
          return history.historyRevision;
        };
        const grant = await mark();
        await personal.clearSearchHistory(revision, grant);
        await assert.rejects(personal.clearSearchHistory(revision, grant), /configuration-changed/);
        assert.deepEqual((await query('')).entries, []);
        await mark();
        await change(await profile(), action, {});
        assert.deepEqual((await query('')).entries, []);
        await mark();
        await clearAsAdministrator(action);
        assert.deepEqual((await query('')).entries, []);
      }
      const cleared = await profile();
      assert.deepEqual(pictureFields(cleared).map(field => field.id), ['uploadProfileImage']);
      await change(cleared, 'changePassword', { currentPassword: replacement, newPassword: next, repeatPassword: next });
    }
  } finally { await personal.signOut(); }
  await assert.rejects(signIn(renamed, replacement), /unauthorized/);
  await checkLogin(renamed, next);
  const protectedAccount = await view(added.value);
  await perform(protectedAccount, 'resetPassword', {});
  await checkLogin(renamed, '');
  await perform(await view('users'), 'deleteUser', { deletedUser: id, confirmName: renamed });
  assert.equal((await view('users')).pages.some(row => row.value === added.value), false);
}
