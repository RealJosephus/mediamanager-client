import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createMemoryBackend, createScopedStorage, isInputField, isUiFieldVisible, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function verifyBranding(owner, read, restore) {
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
    const cleared = await owner.saveAdminState({ CustomCss: '' }, changed.baselineSnapshot);
    assert.equal(cleared.values.CustomCss, '');
    assert.equal(cleared.values.LoginDisclaimer, text.LoginDisclaimer);
    assert.equal((await read()).CustomCss ?? '', '');
  } finally {
    await restore(original);
    const restored = await read();
    for (const key of Object.keys(text)) assert.equal(restored[key] ?? '', original[key] ?? '');
  }
}

export async function verifyLiveSources(owner, read, directory, serverDirectory, kind = 'mediamanager', competingMapping = false) {
  const playlist = 'controlled-source.m3u', guide = 'controlled-guide.xml';
  const file = name => serverDirectory.replace(/\/$/, '') + '/' + name;
  const initial = await read();
  assert.deepEqual(initial.TunerHosts, []);
  assert.deepEqual(initial.ListingProviders, []);
  await writeFile(join(directory, playlist), '#EXTM3U\n#EXTINF:-1 tvg-id="c1" tvg-chno="1",Local channel\nhttp://127.0.0.1:1/original.ts\n');
  await writeFile(join(directory, guide), '<tv><channel id="c1"><display-name>Local channel</display-name></channel>' +
    '<channel id="c2"><display-name>Alternative guide</display-name></channel></tv>');
  const parent = await owner.loadAdminState('LiveTv');
  assert.ok(parent.pages.some(page => page.value === 'live-sources'));
  async function act(key, action, changes = {}) {
    const state = await owner.loadAdminState('live-sources');
    assert.ok(validateUiSchema(state.schema).valid);
    assert.doesNotMatch(JSON.stringify(state), /controlled-source|controlled-guide/);
    const section = state.schema.sections.find(group => group.id === key);
    assert.ok(section?.fields.some(field => field.id === action + ':' + key), key);
    const draft = { ...state.values, ...Object.fromEntries(Object.entries(changes).map(([field, value]) => [key + ':' + field, value])) };
    const inputs = Object.fromEntries(section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, draft))
      .map(field => [field.id, draft[field.id]]));
    const result = await owner.performAdminAction(action + ':' + key, inputs, state.baselineSnapshot);
    assert.equal(result.outcome, 'completed', key);
  }
  await act('TunerHosts:m3u', 'save', { Url: file(playlist), FriendlyName: 'Test tuner', TunerCount: 2 });
  const [created] = (await read()).TunerHosts;
  assert.equal(created.TunerCount, 2);
  assert.equal(created.Url, file(playlist));
  await act('TunerHosts:0', 'save', { TunerCount: 3 });
  const [edited] = (await read()).TunerHosts;
  assert.equal(edited.Id, created.Id);
  assert.equal(edited.Url, created.Url);
  assert.equal(edited.TunerCount, 3);
  await act('ListingProviders:xmltv', 'save', { Path: file(guide), EnableAllTuners: false, EnabledTuners: [edited.Id] });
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
  await act('ListingProviders:0', 'remove');
  assert.deepEqual((await read()).ListingProviders, []);
  await act('TunerHosts:0', 'remove');
  assert.deepEqual((await read()).TunerHosts, []);
}

export async function verifyEmbyEncoding(owner, read) {
  const before = await read();
  const view = await owner.loadAdminState('encoding');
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
  try {
    const saved = await owner.saveAdminState({ EnableThrottling: !before.EnableThrottling }, view.baselineSnapshot);
    assert.equal(saved.values.EnableThrottling, !before.EnableThrottling);
    const updated = await read();
    assert.equal(updated.EnableThrottling, !before.EnableThrottling);
    assert.deepEqual(updated.CodecConfigurations, before.CodecConfigurations);
    assert.equal(updated.HardwareAccelerationMode, before.HardwareAccelerationMode);
    await assert.rejects(owner.saveAdminState({ EnableThrottling: before.EnableThrottling }, view.baselineSnapshot), /configuration-changed/);
  } finally {
    const current = await owner.loadAdminState('encoding');
    await owner.saveAdminState({ EnableThrottling: before.EnableThrottling }, current.baselineSnapshot);
    assert.equal((await read()).EnableThrottling, before.EnableThrottling);
  }
}

export async function verifyAccountOperations(session, address, connect, kind) {
  const initialPassword = kind !== 'emby';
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
  assert.ok((await view('activity')).schema.sections[0].fields.length > 0);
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
  async function checkLogin(username, password) {
    const user = await connect({ address, username, password }, {
      locale: 'en-US', appVersion: '1', deviceId: randomUUID(),
      storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'account-check'),
    });
    try { assert.equal(user.userId, id); }
    finally { await user.signOut(); }
  }
  await checkLogin(name, initialPassword ? password : '');
  const account = await view(added.value);
  await perform(account, 'renameUser', { accountName: renamed });
  const changed = await view(added.value);
  assert.equal(changed.values.accountName, renamed);
  await perform(changed, 'changePassword', { newPassword: replacement, repeatPassword: replacement });
  await checkLogin(renamed, replacement);
  const protectedAccount = await view(added.value);
  await perform(protectedAccount, 'resetPassword', {});
  await checkLogin(renamed, '');
  await perform(await view('users'), 'deleteUser', { deletedUser: id, confirmName: renamed });
  assert.equal((await view('users')).pages.some(row => row.value === added.value), false);
}
