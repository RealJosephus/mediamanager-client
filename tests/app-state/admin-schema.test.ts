import assert from 'node:assert/strict';
import { attachmentBytes } from '../../packages/plugin-sdk/src/file-data.ts';
import test from 'node:test';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { schemaRows } from '../../packages/app-state/src/schema-rows.ts';
import { defaultValuesForSchema, fieldValueIssue, fileAttachment, filePayload, imageAttachment, validImagePreview, schemaInputError, pluginInputValues, restoreSchemaValues, validateUiSchema, validRuleText,
  type SourceAdminState, type SourcePlugin, type UiSchemaDocument } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { AdminPathGrants, createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { adminActionMessage, applyLocaleEnvironment, i18n, serverSchemaText } from '../../packages/i18n/src/index.ts';
import chinese from '../../packages/i18n/src/zh-CN/contracts.json' with { type: 'json' };

test('new passwords must match exactly within the active section and never leak into a hidden action', () => {
  const active = { fieldId: 'change', equals: true };
  const password = { id: 'value', kind: 'secret' as const, label: 'New', autocomplete: 'new-password' as const,
    required: true, visibleWhen: active };
  const confirm = { ...password, id: 'repeat', label: 'Repeat', confirmSecret: 'value' };
  const toggle = { id: 'change', label: 'Change', kind: 'switch' as const };
  const schema: UiSchemaDocument = { version: 1, sections: [{ id: 'access', title: 'Access', fields: [toggle, password, confirm] }] };
  assert.ok(validateUiSchema(schema).valid);
  const pair = { change: true, value: ' a ', repeat: 'a' };
  assert.equal(schemaInputError(schema, pair), 'Repeat — Passwords do not match.');
  assert.throws(() => pluginInputValues(schema, pair), /Passwords do not match/);
  assert.deepEqual(pluginInputValues(schema, { ...pair, change: false }), { change: false });
  assert.deepEqual(pluginInputValues(schema, { ...pair, repeat: pair.value }).value, pair.value);
  assert.match(schemaInputError(schema, { change: true, value: ' ', repeat: ' ' }) ?? '', /required/);
  for (const fields of [[toggle, confirm, password], [toggle, password, { ...confirm, confirmSecret: 'change' }],
    [toggle, { ...password, kind: 'text' }], [toggle, { ...password, defaultValue: 'invalid' }],
    [toggle, password, { ...confirm, autocomplete: 'current-password' }]]) {
    assert.equal(validateUiSchema({ version: 1, sections: [{ id: 'access', title: 'Access', fields }] }).valid, false);
  }
});

test('a remote can scroll a contiguous status block without swallowing a visible action or input', () => {
  const card = (id: string) => ({ kind: 'status-card' as const, id, label: id });
  const toggle = { kind: 'switch' as const, id: 'advanced', label: 'Advanced' };
  const action = { kind: 'danger-action' as const, id: 'inspect', label: 'Inspect',
    visibleWhen: { fieldId: 'advanced', equals: true } };
  const lines = Array.from({ length: 24 }, (_, i) => card('line' + i));
  const next = { kind: 'danger-action' as const, id: 'next', label: 'Next' };
  const fields = [toggle, card('heading'), action, ...lines, next, card('footer')];
  assert.deepEqual(schemaRows(fields, { advanced: false }, true),
    [toggle, [card('heading'), ...lines], next, [card('footer')]]);
  assert.deepEqual(schemaRows(fields, { advanced: true }, true),
    [toggle, [card('heading')], action, lines, next, [card('footer')]]);
  assert.deepEqual(schemaRows(fields, { advanced: true }, false), fields);
});

test('only a multiselect can declare priority, and storage preserves unique choices in their selected order', () => {
  const options = ['en', 'fr', 'es'].map(value => ({ value, label: value.toUpperCase() }));
  const field = { id: 'choices', kind: 'multiselect' as const, label: 'Choices', options, ordered: true };
  const schema = { version: 1 as const, sections: [{ id: 'group', title: 'Settings', fields: [field] }] };
  assert.ok(validateUiSchema(schema).valid);
  for (const change of [{ kind: 'select' }, { kind: 'text', options: undefined }, { ordered: 'true' }]) {
    assert.equal(validateUiSchema({ version: 1, sections: [{ ...schema.sections[0], fields: [{ ...field, ...change }] }] }).valid, false);
  }
  const values = { choices: ['es', 'fr', 'en'] };
  assert.deepEqual(restoreSchemaValues(schema, values), values);
  assert.ok(fieldValueIssue(field, ['fr', 'fr']));
  assert.ok(fieldValueIssue(field, ['fr', 'unknown']));
  assert.equal(fieldValueIssue(field, ['fr', 'en']), undefined);
});

test('raw attachment uploads recover all validated bytes in runtimes without browser codecs', () => {
  for (const length of [1, 2, 3, 254, 255, 256, 4097]) {
    const original = Uint8Array.from({ length }, (_, i) => (i * 73 + 17) & 255);
    const payload = filePayload('private.lrc', Buffer.from(original).toString('base64'));
    const file = fileAttachment(payload, ['lrc']);
    assert.ok(file);
    assert.deepEqual(attachmentBytes(file), original);
  }
});

test('ordered records preserve duplicates and validate every text cell and declared choice', () => {
  const name = { id: 'name', label: 'Name', required: true };
  const actor = { label: 'Actor', value: 'actor' };
  const job = { id: 'job', label: 'Job', options: [actor, { label: 'Writer', value: 'writer' }] };
  const field = { id: 'team', label: 'Team', kind: 'record-list' as const, columns: [name, job], required: true };
  const schema: UiSchemaDocument = { version: 1, sections: [{ id: 'details', title: 'Details', fields: [field] }] };
  const rows = [{ name: 'Taylor', job: 'writer' }, { name: 'Taylor', job: 'actor' }, { name: 'Taylor', job: 'writer' }];
  assert.ok(validateUiSchema(schema).valid);
  assert.deepEqual(defaultValuesForSchema(schema), { team: [] });
  assert.equal(fieldValueIssue(field, []), 'emptyTable');
  assert.equal(fieldValueIssue(field, [{ name: ' ', job: 'actor' }]), 'required');
  assert.equal(fieldValueIssue(field, [{ name: 'Taylor', job: 'producer' }]), 'select');
  assert.equal(fieldValueIssue({ ...field, columns: [name, { ...job, options: [actor,
    { ...job.options[1]!, disabled: true }] }] }, rows), 'select');
  for (const value of [{}, ['one'], new Array(1), [null], [{ name: 'Taylor' }],
    [{ name: 7, job: 'writer' }], [...rows, { ...rows[0], unexpected: 'x' }]]) {
    assert.equal(fieldValueIssue(field, value), 'invalidRecords');
    assert.deepEqual(restoreSchemaValues(schema, { team: value }), { team: [] });
  }
  assert.deepEqual(pluginInputValues(schema, { team: rows }), { team: rows });
  assert.deepEqual(restoreSchemaValues(schema, { team: rows }), { team: rows });
  const keyed = { ...field, recordKey: 'row' };
  const keyedSchema = { ...schema, sections: [{ ...schema.sections[0]!, fields: [keyed] }] };
  const records = rows.map((row, i) => ({ ...row, row: i === 1 ? 'r1' : '' }));
  assert.ok(validateUiSchema(keyedSchema).valid);
  assert.equal(fieldValueIssue(keyed, records), undefined);
  assert.deepEqual(pluginInputValues(keyedSchema, { team: records }), { team: records });
  for (const bad of [rows, [records[1], records[1]], [{ ...records[0], row: 'not a key' }],
    [{ ...records[0], row: 'a'.repeat(129) }], [{ ...records[1], extra: 'untrusted' }]]) {
    assert.equal(fieldValueIssue(keyed, bad), 'invalidRecords');
  }
  for (const recordKey of ['name', 'job', '', 'constructor', '__proto__', 'one two']) {
    assert.ok(!validateUiSchema({ ...schema, sections: [{ ...schema.sections[0], fields: [{ ...field, recordKey }] }] }).valid);
  }
  assert.ok(!validateUiSchema({ ...schema, sections: [{ ...schema.sections[0], fields: [{ id: 'plain', kind: 'text',
    label: 'Text', recordKey: 'row' }] }] }).valid);
  for (const columns of [undefined, [], [name, name], [null], [{ ...name, label: '' }],
    [{ ...job, options: [] }], [{ ...job, options: [actor, actor] }], [{ ...job, options: [{ ...actor, disabled: true }] }]]) {
    assert.equal(validateUiSchema({ version: 1, sections: [{ ...schema.sections[0], fields: [{ ...field, columns }] }] }).valid, false);
  }
});

test('fixed records allow reordering and edits while binding each read-only cell to its original identity', () => {
  const rows = [{ row: 'a', name: 'North', mode: 'auto' }, { row: 'b', name: 'South', mode: 'manual' }];
  const columns = [{ id: 'name', label: 'Name', readOnly: true }, { id: 'mode', label: 'Mode',
    options: [{ value: 'auto', label: 'Automatic' }, { value: 'manual', label: 'Manual' }] }];
  const field = { id: 'units', kind: 'record-list' as const, label: 'Units', columns, defaultValue: rows, recordKey: 'row', fixedRows: true };
  const schema = { version: 1 as const, sections: [{ id: 'main', title: 'Main', fields: [field] }] };
  assert.ok(validateUiSchema(schema).valid);
  const edited = [{ ...rows[1], mode: 'auto' }, rows[0]];
  assert.equal(fieldValueIssue(field, edited), undefined);
  assert.deepEqual(restoreSchemaValues(schema, { units: edited }), { units: edited });
  assert.equal(fieldValueIssue(field, [{ ...rows[0], mode: 'custom' }, rows[1]]), 'select');
  for (const invalid of [[], rows.slice(0, 1), [rows[0], rows[0]], [...rows, { ...rows[0], row: 'c' }],
    [{ ...rows[1], row: '' }, rows[0]], [{ ...rows[0], name: 'South' }, rows[1]], [{ ...rows[0], row: 'c' }, rows[1]]]) {
    assert.equal(fieldValueIssue(field, invalid), 'invalidRecords');
    assert.deepEqual(restoreSchemaValues(schema, { units: invalid }), { units: rows });
  }
  for (const change of [{ fixedRows: 1 }, { fixedRows: false }, { recordKey: undefined }, { defaultValue: undefined },
    { defaultValue: [{ ...rows[0], row: '' }] }, { columns: [{ ...columns[0], readOnly: 1 }, columns[1]] }]) {
    assert.equal(validateUiSchema({ ...schema, sections: [{ ...schema.sections[0], fields: [{ ...field, ...change }] }] }).valid, false);
  }
});

test('server vocabulary is opt-in and survives task detail, account selection and policy writes', async t => {
  const connect: SourcePlugin['connect'] = connectSource;
  const id = 'a'.repeat(32), name = 'Clean Log Directory';
  const channels = { Id: 'b'.repeat(32), Key: 'RefreshInternetChannels', Name: 'Remote feed' };
  const external = { Id: 'c'.repeat(32), Key: 'custom-task', Name: name };
  const updates = { Id: 'd'.repeat(32), Key: 'PluginUpdates', Name: 'Update Plugins' };
  const ExecutionRevision = '"' + 'e'.repeat(64) + '"';
  const permissions = { EnableLyricManagement: true, EnableEmbySubtitleDownloading: false, EnableEmbySubtitleDeletion: true,
    EnabledFolders: [], BlockedMediaFolders: [], EnabledChannels: [], BlockedChannels: [] };
  const user = { Configuration: { SubtitleMode: 'OnlyForced' }, Policy: { IsAdministrator: false, ...permissions } };
  let tag = '"viewer,1"';
  const session = await connect({ address: 'https://server.example', loginMethod: 'api-key', apiKey: 'key' }, {
    appVersion: '1', deviceId: 'test', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'test'),
    fetch: async (url, init) => {
      switch (new URL(String(url)).pathname) {
        case '/Auth/Keys': return Response.json([]);
        case '/System/Info/Public': return Response.json({ Id: 'server' });
        case '/Users': return Response.json([{ Id: id, Name: name }]);
        case '/ScheduledTasks': return Response.json([{ Id: id, Name: name }, channels, external, updates]);
        case '/ScheduledTasks/' + updates.Id: return Response.json({ ...updates, ExecutionRevision, Category: 'Application',
          Description: 'Remote wording', State: 'Idle', Triggers: [] });
        case '/ScheduledTasks/' + channels.Id: return Response.json({ ...channels, ExecutionRevision, Category: 'Remote category',
          Description: 'Remote wording', State: 'Running', Triggers: [] });
        case '/ScheduledTasks/' + external.Id: return Response.json({ ...external, ExecutionRevision, Category: 'Maintenance',
          Description: 'Running', State: 'Idle', Triggers: [] });
        case '/ScheduledTasks/' + id: return Response.json({ Id: id, Name: name, ExecutionRevision, Category: 'Maintenance', State: 'Idle',
          Description: 'Deletes log files that are more than 23 days old.', Triggers: [] });
        case '/Channels': return Response.json({ Items: [] });
        case '/Library/SelectableMediaFolders': return Response.json([]);
        case '/Users/' + id:
          assert.equal(new URL(String(url)).search, '?includeSubtitlePermissions=true');
          return Response.json({ ...user, Id: id, Name: name }, { headers: { ETag: tag } });
        case '/Users/' + id + '/Policy':
          assert.equal(new URL(String(url)).search, '?includeSubtitlePermissions=true');
          assert.equal(new Headers(init?.headers).get('if-match'), tag);
          user.Policy = JSON.parse(String(init?.body));
          tag = '"viewer,2"';
          return new Response(null, { status: 204 });
        default: throw new Error('Unexpected request');
      }
    },
  });
  const original = i18n.language;
  t.after(async () => { await i18n.changeLanguage(original); });
  await applyLocaleEnvironment({ uiLocale: 'zh-CN' });
  const directory = (await session.loadAdminState!('tasks')).pages!;
  const task = directory[0]!;
  const account = (await session.loadAdminState!('users')).pages![0]!;
  assert.equal(account.labelKey, undefined);
  assert.equal(account.label, name);
  assert.equal(serverSchemaText(task.labelKey!, task.label), chinese.TaskCleanLogs);
  const detail = await session.loadAdminState!(task.value);
  const state = detail.schema.sections[0]!.fields[0]!;
  const action = detail.schema.sections[0]!.fields.at(-1)!;
  assert.equal(serverSchemaText(state.statusKey!, String(detail.values.taskState)),
    [chinese.TasksMaintenanceCategory, chinese.state_Idle, chinese.TaskCleanLogsDescription.replace('{days}', '23')].join('\n'));
  assert.equal(serverSchemaText(action.confirmMessageKey!, action.confirmMessage!, action.textParameters),
    chinese.runTask.replace('{name}', chinese.TaskCleanLogs));
  assert.equal(serverSchemaText(directory[1]!.labelKey!, directory[1]!.label), chinese.TaskRefreshChannels);
  const feed = await session.loadAdminState!(directory[1]!.value);
  const feedState = feed.schema.sections[0]!.fields[0]!, stop = feed.schema.sections[0]!.fields.at(-1)!;
  assert.equal(serverSchemaText(feedState.statusKey!, String(feed.values.taskState), feedState.textParameters),
    [chinese.TasksChannelsCategory, chinese.state_Running, chinese.TaskRefreshChannelsDescription].join('\n'));
  assert.equal(serverSchemaText(stop.confirmMessageKey!, stop.confirmMessage!, stop.textParameters),
    chinese.stopTask.replace('{name}', chinese.TaskRefreshChannels));
  assert.equal(directory[2]!.labelKey, undefined);
  const other = await session.loadAdminState!(directory[2]!.value);
  const custom = other.schema.sections[0]!.fields[0]!, run = other.schema.sections[0]!.fields.at(-1)!;
  assert.equal(custom.labelKey, undefined);
  assert.equal(serverSchemaText(custom.statusKey!, String(other.values.taskState), custom.textParameters),
    ['Maintenance', chinese.state_Idle, 'Running'].join('\n'));
  assert.equal(serverSchemaText(run.confirmMessageKey!, run.confirmMessage!, run.textParameters),
    chinese.runTask.replace('{name}', name));
  assert.equal(serverSchemaText(directory[3]!.labelKey!, directory[3]!.label), chinese.TaskUpdatePlugins);
  const plugins = await session.loadAdminState!(directory[3]!.value);
  const progress = plugins.schema.sections[0]!.fields[0]!;
  assert.equal(serverSchemaText(progress.statusKey!, String(plugins.values.taskState), progress.textParameters),
    [chinese.TasksApplicationCategory, chinese.state_Idle, chinese.TaskUpdatePluginsDescription].join('\n'));
  const form = await session.loadAdminState!(account.value);
  assert.equal(validateUiSchema(form.schema).valid, true);
  const option = form.schema.sections[0]!.fields[0]!.options!.find(entry => entry.value === 'OnlyForced')!;
  assert.equal(serverSchemaText(option.labelKey!, option.label), chinese.choice_OnlyForced);
  const permission = form.schema.sections[1]!.fields[0]!;
  assert.equal(form.values['policy.EnableEmbySubtitleDownloading'], false);
  assert.equal(form.values['policy.EnableEmbySubtitleDeletion'], true);
  assert.equal(serverSchemaText(permission.labelKey!, permission.label), chinese.setting_IsAdministrator);
  await session.saveAdminState!({ [permission.id]: true }, form.baselineSnapshot);
  assert.deepEqual(user, { Configuration: { SubtitleMode: 'OnlyForced' }, Policy: { IsAdministrator: true, ...permissions } });
  assert.equal(serverSchemaText('server:rules', '', { path: '/{name}/id' }), chinese.rules.replace('{path}', '/{name}/id'));
  assert.equal(serverSchemaText('server:setting_EnableRealtimeMonitor', 'Monitor file changes'), chinese.setting_EnableRealtimeMonitor);
  assert.equal(serverSchemaText('server:setting_CorsHosts', 'CORS hosts'), chinese.setting_CorsHosts);
  assert.equal(serverSchemaText('server:setting_PathSubstitutions', 'Path substitutions'), chinese.setting_PathSubstitutions);
  assert.equal(serverSchemaText('server:json/TypeOptions', 'Type options (JSON)'), chinese.setting_TypeOptions + ' (JSON)');
  assert.equal(serverSchemaText('server:setting_UnknownOption', 'Unknown option'), 'Unknown option');
});

test('form errors expose stable reasons independently of the schema language and never include user input', () => {
  const field = { id: 'gain', label: 'Gain', kind: 'number', required: true, min: 1, step: 0.5, max: 10 } as const;
  const schema = { version: 1, sections: [{ id: 'mix', title: 'Mix', fields: [field] }] } as const;
  assert.deepEqual([undefined, 0, 11, 1.25, 1.5].map(value => fieldValueIssue(field, value)),
    ['required', 'minimum', 'maximum', 'increment', undefined]);
  assert.equal(schemaInputError(schema, { gain: 1.25 }), 'Gain — Use increments of 0.5.');
  assert.equal(schemaInputError(schema, { gain: 'private' }, (input, reason) => input.id + '/' + reason), 'gain/number');
});

test('backup validation exposes stable reasons without copying server paths into UI messages', async () => {
  const connect: SourcePlugin['connect'] = connectSource;
  const responses = [
    Response.json({ status: 422, code: 'volume_mismatch', path: '/private/location' }, { status: 422 }),
    Response.json({ status: 422, code: 'newer_server_required' }, { status: 422 }),
    Response.json({ status: 422, code: '/private/location' }, { status: 422 }),
    new Response('Error processing request.', { status: 422 }), new Response(null, { status: 409 }), new Response(null, { status: 412 }),
  ];
  const session = await connect({ address: 'https://server.example', loginMethod: 'api-key', apiKey: 'key' }, {
    appVersion: '1', deviceId: 'test', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'test'),
    fetch: async url => {
      switch (new URL(String(url)).pathname) {
        case '/Auth/Keys': return Response.json([]);
        case '/System/Info/Public': return Response.json({ Id: 'server' });
        case '/Backup/Restore': return responses.shift()!;
        default: throw new Error('Unexpected request');
      }
    },
  });
  const restore = () => session.performAdminAction!('restoreBackup', { archive: 'backup.zip' });
  const original = i18n.language;
  try {
    await i18n.changeLanguage('en-US');
    const mismatch = await restore();
    assert.equal(mismatch.outcome, 'blocked');
    assert.doesNotMatch(JSON.stringify(mismatch), /private/);
    assert.match(adminActionMessage(mismatch), /destination volume differs/);
    assert.match(adminActionMessage(await restore()), /Update the server/);
    assert.match(adminActionMessage(await restore()), /HTTP 422/);
    assert.match(adminActionMessage(await restore()), /HTTP 422/);
    const conflict = await restore();
    assert.equal(conflict.refresh, true);
    assert.match(adminActionMessage(conflict), /backup conflicts/);
    const stale = await restore();
    assert.equal(stale.refresh, true);
    assert.equal(adminActionMessage(stale), adminActionMessage(conflict));
    assert.doesNotMatch(adminActionMessage(stale), /409/);
  } finally { await i18n.changeLanguage(original); }
});

test('form values retain structured defaults and submit visible declared inputs only', () => {
  const options = [{ value: 'a,b', label: 'One option' }, { value: 'c', label: 'Another option' }];
  const schema: UiSchemaDocument = { version: 1, sections: [{ id: 'options', title: 'Options', fields: [
    { kind: 'text', id: 'name', label: 'Name' },
    { kind: 'select', id: 'mode', label: 'Mode', options },
    { kind: 'switch', id: 'advanced', label: 'Advanced' },
    { kind: 'secret', id: 'secret', label: 'Secret', visibleWhen: { fieldId: 'advanced', equals: true } },
    { kind: 'number', id: 'level', label: 'Level', min: 0.1, max: 1, step: 0.1, defaultValue: 0.3 },
    { kind: 'multiselect', id: 'choices', label: 'Choices', options, defaultValue: ['a,b'] },
    { kind: 'key-value-table', id: 'aliases', label: 'Aliases', defaultValue: { key: 'value' } },
    { kind: 'path-rules', id: 'paths', label: 'Paths', defaultValue: [{ path: '/', value: 'root' }] },
    { kind: 'directory-picker', id: 'mount', label: 'Mount', options },
    { kind: 'rule-io', id: 'regex', label: 'Patterns', ruleFormat: 'regex', defaultValue: 'a.+' },
    { kind: 'status-card', id: 'ready', label: 'Ready' },
    { kind: 'danger-action', id: 'reset', label: 'Reset', confirmMessage: 'Reset?' },
    { kind: 'sandbox-html-link', id: 'doc', label: 'Editor' },
  ] }] };
  assert.equal(validateUiSchema(schema).valid, true);
  const defaults = defaultValuesForSchema(schema);
  assert.deepEqual(restoreSchemaValues(schema, null), defaults);
  const inputs = pluginInputValues(schema, { ...defaults, ready: true, reset: true, doc: 'page', other: 'ignored', secret: 'private' });
  assert.deepEqual(inputs, { name: '', mode: 'a,b', advanced: false, level: 0.3, choices: ['a,b'],
    aliases: { key: 'value' }, paths: [{ path: '/', value: 'root' }], mount: '', regex: 'a.+' });
  assert.throws(() => pluginInputValues(schema, { ...inputs, level: 0.32 }), /increments/);
  assert.throws(() => pluginInputValues(schema, { ...inputs, choices: ['a', 'b'] }), /listed/);
  assert.throws(() => pluginInputValues(schema, { ...inputs, aliases: 'key=value' }), /key/);
  assert.throws(() => pluginInputValues(schema, { ...inputs, paths: [{ path: '/x', value: 'one' }, { path: '/x/', value: 'two' }] }), /unique absolute/);
  assert.throws(() => pluginInputValues(schema, { ...inputs, mount: 'unknown' }), /listed directory/);
  assert.equal(validRuleText('hello.*\n[abc]', 'regex'), true);
  assert.equal(validRuleText('hello\n[a', 'regex'), false);
  assert.equal(validRuleText('not JSON', undefined), false);
  const saved = restoreSchemaValues(schema, { choices: ['c'], aliases: { one: 'label' }, paths: [{ path: '/dir', value: 'x' }], ready: true });
  assert.deepEqual(saved.choices, ['c']);
  assert.deepEqual(saved.aliases, { one: 'label' });
  assert.deepEqual(saved.paths, [{ path: '/dir', value: 'x' }]);
  assert.equal(Object.hasOwn(saved, 'ready'), false);
  assert.deepEqual(restoreSchemaValues(schema, { choices: 'c', aliases: '{}', paths: '[]' }), defaults);
});

test('native and web administrator views forward independent formatting preferences to the same source', async () => {
  const calls: unknown[] = [];
  const plugin: SourcePlugin = { manifest: { id: 'test-source', version: '1.0.0', slot: 'source', name: 'Test',
    sourceCapabilities: ['declarativeAdmin'] }, async connect() {
    return { serverId: 'server', serverName: 'Server', playable: true, signOut: async () => {},
      async loadAdminState(page, presentation, language, formats) {
        calls.push([page, presentation, language, formats]);
        return { schema: { version: 1, sections: [{ id: 'info', title: 'Details',
          fields: [{ kind: 'status-card', id: 'status', label: 'Status' }] }] }, values: { status: 'ok' }, baselineSnapshot: {} };
      },
    };
  } };
  const hub = createLibraryHub([plugin], '1', { locale: 'zh-CN' });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  const formats = { formatLocale: 'de-DE', hourCycle: 'h12' } as const;
  for (const presentation of [undefined, 'form'] as const) await hub.loadAdminView(slotId, 'activity', presentation, formats);
  assert.deepEqual(calls, [['activity', undefined, 'zh-CN', formats], ['activity', 'form', 'zh-CN', formats]]);
});

test('dependent forms expose only approved discrete previews and retain the saved selection until one confirmed write', async () => {
  const calls: unknown[] = [];
  const form = (automatic: boolean, version: number): SourceAdminState => ({
    schema: { version: 1, sections: [
      { id: 'modes', title: 'Modes', fields: [
        { id: 'auto', kind: 'switch', label: 'Automatic' },
        { id: 'password', kind: 'secret', label: 'Password' },
        ...automatic ? [] : [{ id: 'level', kind: 'number' as const, label: 'Level', min: 1, max: 10 }],
      ] },
      { id: 'commands', title: 'Commands', fields: [{ id: 'reset', kind: 'danger-action', label: 'Reset', confirmMessage: 'Reset?' }] },
    ] }, editableFields: ['auto', 'password', ...automatic ? [] : ['level']], previewFields: ['auto'],
    values: { auto: automatic, password: '', ...!automatic && { level: 2 } }, baselineSnapshot: { version, internal: 'private' },
  });
  const plugin: SourcePlugin = { manifest: { id: 'editor', version: '1.0.0', slot: 'source', name: 'Editor',
    sourceCapabilities: ['declarativeAdmin'] }, async connect() {
    return { serverId: 'server', serverName: 'Server', playable: true, signOut: async () => {},
      async loadAdminState(page) {
        return page === 'secret' ? { ...form(true, 1), previewFields: ['password'] } : form(true, 1);
      },
      async previewAdminState(selection, baseline) {
        calls.push(['preview', selection, baseline.version]);
        return form(selection.auto === true, Number(baseline.version) + 1);
      },
      async saveAdminState(changes, baseline) {
        calls.push(['save', changes, baseline.version]);
        const next = form(false, Number(baseline.version) + 1);
        return { ...next, values: { ...next.values, ...changes } };
      },
      async performAdminAction() { throw Error('unexpected command'); },
    };
  } };
  const hub = createLibraryHub([plugin], '1');
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  await assert.rejects(hub.loadAdminView(slotId, 'secret'), /response/);
  const original = await hub.loadAdminView(slotId, 'modes', 'form');
  assert.deepEqual(original.previewFields, ['auto']);
  await assert.rejects(hub.previewAdminView(slotId, original.revision, { password: 'secret' }), /forbidden/);
  await assert.rejects(hub.previewAdminView(slotId, original.revision, { auto: false, password: '' }), /forbidden/);
  await assert.rejects(hub.previewAdminView(slotId, original.revision, { auto: 1 }), /invalid-setting/);
  await assert.rejects(hub.saveAdminView(slotId, original.revision, { auto: false }), /configuration-changed/);
  assert.deepEqual(calls, []);
  const selection = { auto: false };
  const pending = hub.previewAdminView(slotId, original.revision, selection);
  selection.auto = true;
  await assert.rejects(hub.saveAdminView(slotId, original.revision, { password: 'changed' }), /configuration-changed/);
  const preview = await pending;
  assert.equal(preview.previewActive, true);
  assert.equal(preview.values.auto, true);
  assert.equal(preview.values.level, 2);
  assert.equal(preview.canPerformActions, false);
  assert.doesNotMatch(JSON.stringify(preview), /private/);
  await assert.rejects(hub.performAdminAction(slotId, preview.revision, 'reset', {}), /forbidden/);
  await assert.rejects(hub.previewAdminView(slotId, original.revision, { auto: true }), /configuration-changed/);
  await assert.rejects(hub.saveAdminView(slotId, preview.revision, { level: 3 }), /configuration-changed/);
  await assert.rejects(hub.saveAdminView(slotId, preview.revision, { auto: false, level: 11 }), /invalid-setting/);
  const restored = await hub.previewAdminView(slotId, preview.revision, { auto: true });
  assert.equal(restored.previewActive, false);
  assert.equal(Object.hasOwn(restored.values, 'level'), false);
  assert.equal(restored.canPerformActions, true);
  const again = await hub.previewAdminView(slotId, restored.revision, { auto: false });
  const final = await hub.saveAdminView(slotId, again.revision, { auto: false, level: 3 });
  assert.equal(final.previewActive, false);
  assert.deepEqual(final.values, { auto: false, level: 3, password: '' });
  assert.deepEqual(calls, [['preview', { auto: false }, 1], ['preview', { auto: true }, 2], ['preview', { auto: false }, 3],
    ['save', { auto: false, level: 3 }, 4]]);
});

test('read-only admin queries grant no writes, file access or secret input', async () => {
  const state: SourceAdminState = { schema: { version: 1, sections: [
    { id: 'matches', title: 'Matches', fields: [{ kind: 'status-card', id: 'row', label: 'Result' }] },
    { id: 'criteria', title: 'Criteria', fields: [{ kind: 'text', id: 'term', label: 'Search' }] },
  ] }, query: { section: 'criteria', results: 'matches', applyLabel: 'Search', resetLabel: 'Clear' },
  values: { term: '', row: 'Welcome' }, baselineSnapshot: { internal: 'private' } };
  let seen: unknown;
  const plugin: SourcePlugin = { manifest: { id: 'read-source', version: '1.0.0', slot: 'source', name: 'Search',
    sourceCapabilities: ['declarativeAdmin'] }, async connect() {
    return { serverId: 'server', serverName: 'Server', playable: true, signOut: async () => {},
      async loadAdminState(page, _presentation, _locale, _formats, query) {
        seen = query;
        if (page === 'write') return { ...state, editableFields: ['term'] };
        if (page === 'mixed') return { ...state, query: { ...state.query!, results: 'criteria' } };
        if (page === 'secret') return { ...state, schema: { version: 1, sections: [state.schema.sections[0]!,
          { id: 'criteria', title: 'Criteria', fields: [{ kind: 'secret', id: 'term', label: 'Secret' }] }] } };
        return state;
      },
      async saveAdminState() { throw Error('unexpected save'); },
      async performAdminAction() { throw Error('unexpected action'); },
      async browseAdminDirectory() { throw Error('unexpected files'); },
    };
  } };
  const hub = createLibraryHub([plugin], '1');
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  const criteria = { term: 'Calendar' };
  const view = await hub.loadAdminView(slotId, 'results', 'form', undefined, undefined, criteria);
  assert.deepEqual(seen, criteria);
  assert.notEqual(seen, criteria);
  assert.deepEqual(view.query, state.query);
  assert.equal(view.canPerformActions, false);
  assert.equal(view.canBrowseDirectories, false);
  assert.deepEqual(view.editableFields, []);
  await assert.rejects(hub.saveAdminView(slotId, view.revision, {}), /configuration-changed/);
  await assert.rejects(hub.performAdminAction(slotId, view.revision, 'term', {}), /configuration-changed/);
  for (const page of ['write', 'mixed', 'secret']) await assert.rejects(hub.loadAdminView(slotId, page), /response/);
});

test('a standard account form has a separate grant from server and item administration', async () => {
  const calls: unknown[] = [];
  const form = (value: string): SourceAdminState => ({
    schema: { version: 1, sections: [{ id: 'personal', title: 'Private', fields: [
      { kind: 'text', id: 'nickname', label: 'Nickname' },
      { kind: 'image-preview', id: 'avatar', label: 'Avatar' },
      { kind: 'danger-action', id: 'apply', label: 'Apply', confirmMessage: 'Apply changes?' },
    ] }] }, editableFields: ['nickname'], values: { nickname: value }, baselineSnapshot: { grant: value },
  });
  const plugin: SourcePlugin = { manifest: { id: 'profile-source', version: '1.0.0', slot: 'source', name: 'Test',
    sourceCapabilities: ['declarativeAccount'] }, async connect() {
    return { serverId: 'server', serverName: 'Server', userId: 'user', accountKind: 'user', playable: true, signOut: async () => {},
      async loadAdminState() { throw new Error('unexpected server access'); },
      async loadItemAdminState() { throw new Error('unexpected item access'); },
      async performAdminAction() { throw new Error('unexpected server action'); },
      async saveAdminState() { throw new Error('unexpected server write'); },
      async readAdminImage() { throw new Error('unexpected server image'); },
      async browseAdminDirectory() { throw new Error('unexpected directory access'); },
      async loadAccountState(page, language, formats) {
        if (page === 'html') return { ...form('name'), document: {
          title: 'Internal', origin: 'https://example.net', html: '', adapterScript: '', valueField: 'nickname',
        } };
        calls.push([page, language, formats]);
        return form('name');
      },
      async readAccountImage(baseline, field) {
        calls.push([field, baseline]);
        return 'https://example.net/image.jpg';
      },
      async saveAccountState(changes, baseline) {
        calls.push([changes, baseline]);
        return form(String(changes.nickname));
      },
      async performAccountAction(action, inputs, baseline) {
        calls.push([action, inputs, baseline]);
        return { outcome: 'completed', message: 'Applied' };
      },
    };
  } };
  const hub = createLibraryHub([plugin], '1', { locale: 'zh-CN' });
  const { slotId, capabilities } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  assert.deepEqual(capabilities, ['declarativeAccount']);
  await assert.rejects(hub.loadAdminView(slotId), /forbidden/);
  await assert.rejects(hub.loadAdminView(slotId, 'settings'), /forbidden/);
  const formats = { formatLocale: 'de-DE', hourCycle: 'h12' } as const;
  const first = await hub.loadAdminView(slotId, undefined, 'form', formats, 'account');
  assert.equal(first.canBrowseDirectories, false);
  assert.equal(first.canPerformActions, true);
  assert.deepEqual(first.editableFields, ['nickname']);
  assert.ok(!Object.hasOwn(first, 'baselineSnapshot'));
  assert.equal(await hub.readAdminImage(slotId, first.revision, 'avatar'), 'https://example.net/image.jpg');
  await assert.rejects(hub.browseAdminDirectory(slotId, first.revision, 'nickname'), /forbidden/);
  const second = await hub.saveAdminView(slotId, first.revision, { nickname: 'new' });
  await assert.rejects(hub.performAdminAction(slotId, first.revision, 'apply', { nickname: 'new' }), /configuration-changed/);
  await assert.rejects(hub.performAdminAction(slotId, second.revision, 'apply', { other: true }), /forbidden/);
  await hub.performAdminAction(slotId, second.revision, 'apply', { nickname: 'saved' });
  assert.deepEqual(calls, [[undefined, 'zh-CN', formats], ['avatar', { grant: 'name' }],
    [{ nickname: 'new' }, { grant: 'name' }], ['apply', { nickname: 'saved' }, { grant: 'new' }]]);
  await assert.rejects(hub.loadAdminView(slotId, 'html', 'form', formats, 'account'), /response/);
  await assert.rejects(hub.readAdminImage(slotId, second.revision, 'avatar'), /configuration-changed/);
});

test('account forms require an authenticated personal identity even when a provider exports the method', async () => {
  for (const accountKind of ['admin-api-key', 'anonymous', 'user'] as const) {
    const plugin: SourcePlugin = { manifest: { id: 'profile-source', version: '1.0.0', slot: 'source', name: 'Test',
      sourceCapabilities: ['declarativeAccount'] }, async connect() {
      return { serverId: 'server', serverName: 'Server', accountKind, playable: false, signOut: async () => {},
        async loadAccountState() { throw new Error('unexpected account access'); } };
    } };
    const hub = createLibraryHub([plugin], '1');
    const slot = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
    assert.deepEqual(slot.capabilities, []);
    await assert.rejects(hub.loadAdminView(slot.slotId, undefined, undefined, undefined, 'account'), /forbidden/);
  }
});

test('a standard item editor can confirm a scoped action without exposing server administration', async () => {
  const calls: unknown[] = [];
  const plugin: SourcePlugin = { manifest: { id: 'item-source', version: '1.0.0', slot: 'source', name: 'Test',
    sourceCapabilities: ['declarativeItemAdmin', 'declarativeAdmin'] }, async connect() {
    return { serverId: 'server', serverName: 'Server', userId: 'user', playable: true, signOut: async () => {},
      async loadItemAdminState(page, presentation, language) {
        if (page !== 'local:42') throw new Error('forbidden');
        calls.push([page, presentation, language]);
        return { schema: { version: 1, sections: [{ id: 'edit', title: 'Details',
          fields: [{ kind: 'danger-action', id: 'apply', label: 'Apply', confirmMessage: 'Apply changes?' }] }] },
          values: {}, baselineSnapshot: { page, revision: 42 } };
      },
      async performAdminAction(action, values, baseline) {
        calls.push([action, values, baseline]);
        return { outcome: 'completed', message: 'Applied', itemRemoved: true, refresh: false };
      },
    };
  } };
  const hub = createLibraryHub([plugin], '1', { locale: 'zh-CN' });
  const slot = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  assert.deepEqual(slot.capabilities, ['declarativeItemAdmin']);
  await assert.rejects(hub.loadAdminView(slot.slotId), /forbidden/);
  await assert.rejects(hub.loadAdminView(slot.slotId, 'settings'), /forbidden/);
  const view = await hub.loadAdminView(slot.slotId, 'local:42', 'form');
  const applied = await hub.performAdminAction(slot.slotId, view.revision, 'apply', {});
  assert.equal(applied.itemRemoved, true);
  await assert.rejects(hub.performAdminAction(slot.slotId, view.revision, 'apply', {}), /configuration-changed/);
  assert.deepEqual(calls, [['local:42', 'form', 'zh-CN'], ['apply', {}, { page: 'local:42', revision: 42 }]]);
});

test('admin page requests cannot invalidate a newer private editor or return a secret after disconnect', async () => {
  const slow = Promise.withResolvers<void>(), save = Promise.withResolvers<void>();
  const secret = Promise.withResolvers<void>(), resource = Promise.withResolvers<void>();
  const opened: string[] = [];
  let writes = 0;
  const state = (page: string): SourceAdminState => ({
    schema: { version: 1, sections: [{ id: 'editor', title: 'Settings', fields: [
      { kind: 'text', id: 'value', label: 'Value' },
      { kind: 'danger-action', id: 'show', label: 'Show key', confirmMessage: 'Show the key?' },
    ] }] },
    values: { value: page }, editableFields: ['value'], baselineSnapshot: { page },
    document: { origin: 'https://server.example', html: '<div></div>', title: page, adapterScript: '', valueField: 'value' },
  });
  const plugin: SourcePlugin = { manifest: { id: 'admin-source', slot: 'source', version: '1.0.0', name: 'Test',
    sourceCapabilities: ['declarativeAdmin'] }, async connect() {
    let active = '';
    return { serverId: 'server', serverName: 'Server', playable: true, signOut: async () => {},
      async loadAdminState(page = 'root') {
        opened.push(page);
        if (page === 'slow') await slow.promise;
        if (page === 'failed') throw new Error('request');
        active = page;
        return state(page);
      },
      async saveAdminState(_changes, prior) {
        writes++;
        assert.equal(prior.page, active);
        await save.promise;
        assert.equal(prior.page, active);
        return state(active);
      },
      async readAdminResource() { await resource.promise; return 'old script'; },
      async performAdminAction() {
        await secret.promise;
        return { outcome: 'completed', message: '', secret: 'private' };
      },
    };
  } };
  const hub = createLibraryHub([plugin], '1');
  const connect = async () => (await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} })).slotId;
  const first = await connect(), second = await connect();
  const pending = hub.loadAdminView(first, 'slow');
  const next = hub.loadAdminView(first, 'editor');
  assert.equal((await hub.loadAdminView(second, 'independent')).values.value, 'independent');
  assert.deepEqual(opened, ['slow', 'independent']);
  slow.resolve();
  const [old, editor] = await Promise.all([pending, next]);
  await assert.rejects(hub.saveAdminView(first, old.revision, { value: 'stale' }), /configuration-changed/);
  const script = hub.readAdminResource(first, editor.revision, 'old.js', 'script');
  const saving = hub.saveAdminView(first, editor.revision, { value: 'updated' });
  const queued = hub.loadAdminView(first, 'after-save');
  await assert.rejects(hub.saveAdminView(first, editor.revision, { value: 'again' }), /configuration-changed/);
  await assert.rejects(hub.performAdminAction(first, editor.revision, 'show', { value: 'editor' }), /configuration-changed/);
  assert.equal(writes, 1);
  assert.equal(opened.at(-1), 'editor');
  save.resolve();
  await saving;
  assert.equal((await queued).values.value, 'after-save');
  resource.resolve();
  await assert.rejects(script, /configuration-changed/);
  const failed = hub.loadAdminView(first, 'failed');
  const recovered = hub.loadAdminView(first, 'recovered');
  await assert.rejects(failed, /request/);
  const view = await recovered;
  const reveal = hub.performAdminAction(first, view.revision, 'show', { value: 'recovered' });
  const waiting = hub.loadAdminView(first, 'must-not-open');
  await hub.removeSlot(first);
  secret.resolve();
  await Promise.all([assert.rejects(reveal, /forbidden/), assert.rejects(waiting, /forbidden/)]);
  assert.equal(opened.includes('must-not-open'), false);
  await hub.close();
});

test('image previews and file confirmation are bound to one action and revision', async t => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const picture = 'data:image/png;base64,' + png;
  assert.deepEqual(imageAttachment(png), { bytes: Buffer.from(png, 'base64').length, width: 1, height: 1, mime: 'image/png', source: picture });
  assert.equal(imageAttachment(png + '=='), undefined);
  const oversized = Buffer.from(png, 'base64');
  oversized.writeUInt32BE(0x7fffffff, 16);
  assert.equal(imageAttachment(oversized.toString('base64')), undefined);
  assert.equal(validImagePreview('file:///etc/image.png'), false);
  assert.equal(validImagePreview('https://secret@img.example/protected.jpg'), false);
  assert.equal(validImagePreview('https://img.example/public.jpg'), true);
  assert.equal(validImagePreview('data:image/svg+xml;base64,PHN2Zy8+'), false);
  const upload = { kind: 'danger-action', id: 'upload', label: 'Upload', confirmMessage: 'Upload?', attachment: 'image' } as const;
  const file = { ...upload, id: 'attach', attachment: 'file', extensions: ['srt', 'vtt'], maxBytes: 1 } as const;
  const schema: UiSchemaDocument = { version: 1, sections: [{ id: 'files', title: 'Images', fields: [
    { kind: 'image-preview', id: 'preview', label: 'Cover' }, upload, file,
    { kind: 'danger-action', id: 'remove', label: 'Remove', confirmMessage: 'Remove?' },
  ] }] };
  assert.equal(validateUiSchema(schema).valid, true);
  for (const field of [{ ...upload, kind: 'text' }, { ...upload, attachment: 'script' }, { ...upload, extensions: ['jpg'] },
    { ...upload, maxBytes: 1 }, ...[0, -1, 0.5, 22_000_001, null, '1'].map(maxBytes => ({ ...file, maxBytes })),
    ...[undefined, [], [''], ['SRT'], ['srt', 'srt'], ['../x'], ['a,b'], ['a"b']].map(extensions => ({ ...file, extensions }))]) {
    assert.equal(validateUiSchema({ version: 1, sections: [{ id: 'x', title: 'Images', fields: [field] }] }).valid, false);
  }
  const payload = filePayload('/private/movie.commentary.SRT', 'YQ==');
  assert.equal(payload, 'srt:YQ==');
  assert.equal(fileAttachment(payload, file.extensions)?.bytes, 1);
  assert.equal(fileAttachment('srt:YWI=', file.extensions, 1), undefined);
  assert.equal(fileAttachment('srt:YWI=', file.extensions, 2)?.bytes, 2);
  assert.deepEqual(restoreSchemaValues(schema, { preview: picture, upload: picture, attach: payload }), {});
  const delayed = Promise.withResolvers<string>();
  const writes: unknown[] = [];
  let reads = 0;
  const plugin: SourcePlugin = { manifest: { id: 'image-source', version: '1.0.0', slot: 'source', name: 'Test',
    sourceCapabilities: ['declarativeAdmin'] }, async connect() {
    return { serverId: 'server', serverName: 'Server', playable: true, signOut: async () => {},
      loadAdminState: async (page = 'first') => ({ schema, values: {}, baselineSnapshot: { page } }),
      async readAdminImage(baseline, id) {
        reads++;
        assert.equal(id, 'preview');
        assert.equal(baseline.page, 'first');
        return reads === 1 ? picture : reads === 2 ? 'javascript:1' : delayed.promise;
      },
      async performAdminAction(id, values, baseline) {
        writes.push([id, values, baseline]);
        return { outcome: 'completed', message: 'Done' };
      },
    };
  } };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} });
  const a = await hub.loadAdminView(slotId);
  const read = (field: string) => hub.readAdminImage(slotId, a.revision, field);
  const act = (id: string, values: Record<string, unknown>) => hub.performAdminAction(slotId, a.revision, id, values);
  await assert.rejects(read('remove'), /forbidden/);
  assert.equal(await read('preview'), picture);
  await assert.rejects(read('preview'), /invalid-setting/);
  for (const bad of [undefined, picture.replace('png', 'jpeg'), 'https://img.example/public.jpg', picture.replace('A', '!')]) {
    await assert.rejects(act('upload', { upload: bad }), /invalid-setting/);
  }
  await assert.rejects(act('remove', { remove: picture }), /forbidden/);
  await assert.rejects(act('upload', { preview: picture, upload: picture }), /forbidden/);
  await act('upload', { upload: picture });
  assert.deepEqual(writes, [['upload', { upload: picture }, { page: 'first' }]]);
  for (const bad of [picture, 'srt:', 'srt:YQ', 'srt:YWI=', 'srt:YR==', 'srt:!!!=', 'ssa:YQ==', 'srt:../YQ==', { data: payload }]) {
    await assert.rejects(act('attach', { attach: bad }), /invalid-setting/);
  }
  await assert.rejects(act('attach', { attach: payload, upload: picture }), /forbidden/);
  await act('attach', { attach: payload });
  assert.deepEqual(writes[1], ['attach', { attach: payload }, { page: 'first' }]);
  assert.deepEqual(a.values, {});
  const late = read('preview');
  const b = await hub.loadAdminView(slotId, 'second');
  delayed.resolve(picture);
  await assert.rejects(late, /configuration-changed/);
  await assert.rejects(act('upload', { upload: picture }), /configuration-changed/);
  await assert.rejects(act('attach', { attach: payload }), /configuration-changed/);
  assert.deepEqual(b.values, {});
  assert.equal(reads, 3);
  assert.equal(writes.length, 2);
});

test('the latest path listing revokes missing descendants and distinguishes files from directories', async () => {
  const grants = new AdminPathGrants();
  const field = { id: 'key', kind: 'file-picker' } as const;
  const root = { value: 'vault', label: 'Root' }, folder = { value: 'folder', label: 'Folder' };
  const file = { kind: 'file', value: 'cert', label: 'Certificate' } as const;
  await grants.list(field, undefined, async () => [root]);
  await grants.list(field, root.value, async () => [folder]);
  await grants.list(field, folder.value, async () => [file]);
  assert.ok(grants.allows(field, file.value));
  assert.equal(grants.parent(field, file.value), folder.value);
  assert.ok(!grants.allows(field, folder.value));
  await assert.rejects(grants.list(field, file.value, async () => []), /forbidden/);
  await assert.rejects(grants.list(field, folder.value, async () => [file, file]), /response/);
  await assert.rejects(grants.list(field, folder.value, async () => [root]), /response/);
  const delayed = Promise.withResolvers<void>();
  const stale = grants.list(field, folder.value, async () => { await delayed.promise; return [file]; });
  await grants.list(field, undefined, async () => [{ ...root, disabled: true }]);
  delayed.resolve();
  await assert.rejects(stale, /configuration-changed/);
  assert.ok(!grants.allows(field, file.value));
  await assert.rejects(grants.list(field, folder.value, async () => []), /forbidden/);
  await grants.list(field, undefined, async () => [file]);
  await grants.list(field, undefined, async () => [{ ...file, kind: 'directory' }]);
  assert.ok(!grants.allows(field, file.value));
  await assert.rejects(grants.list({ ...field, kind: 'directory-picker' }, undefined, async () => [file]), /response/);
});

test('a nested mount is navigable from either listing without permitting cycles or moving a file grant', async () => {
  const grants = new AdminPathGrants();
  const field = { id: 'key', kind: 'file-picker' } as const;
  const home = { value: 'home', label: 'Home' }, other = { value: 'other', label: 'Other' };
  const sub = { value: 'sub', label: 'Subdirectory' }, mount = { value: 'mount', label: 'Keys' };
  const file = { kind: 'file', value: 'key', label: 'Certificate' } as const;
  const roots = [mount, home, other];
  await grants.list(field, undefined, async () => roots);
  await grants.list(field, home.value, async () => [sub]);
  assert.deepEqual(await grants.list(field, sub.value, async () => [mount]), [mount]);
  await grants.list(field, mount.value, async () => [file]);
  await grants.list(field, undefined, async () => roots);
  await assert.rejects(grants.list(field, mount.value, async () => [home]), /response/);
  await assert.rejects(grants.list(field, other.value, async () => [mount]), /response/);
  await assert.rejects(grants.list(field, sub.value, async () => [{ ...mount, kind: 'file' }]), /response/);
  await assert.rejects(grants.list(field, home.value, async () => [file]), /response/);
  assert.equal(grants.parent(field, file.value), mount.value);
  await grants.list(field, home.value, async () => []);
  await assert.rejects(grants.list(field, sub.value, async () => []), /forbidden/);
  assert.equal(grants.parent(field, file.value), mount.value);
  await grants.list(field, other.value, async () => [mount]);
  await grants.list(field, undefined, async () => [home, other]);
  assert.ok(!grants.allows(field, file.value));
  await assert.rejects(grants.list(field, mount.value, async () => []), /forbidden/);
  await grants.list(field, other.value, async () => [mount]);
  assert.ok(!grants.allows(field, file.value));
  await grants.list(field, mount.value, async () => [file]);
  assert.ok(grants.allows(field, file.value));
});

test('directory grants and confirmed action inputs belong to one field, slot and revision', async () => {
  const state: SourceAdminState = { schema: { version: 1, sections: [
    { id: 'edit', title: 'Settings', fields: [
      { kind: 'directory-picker', id: 'one', label: 'First' }, { kind: 'directory-picker', id: 'two', label: 'Second' },
      { kind: 'file-picker', id: 'keyFile', label: 'Key file' },
      { kind: 'status-card', id: 'info', label: 'Status' },
    ] }, { id: 'run', title: 'Task', fields: [
      { kind: 'text', id: 'argument', label: 'Argument', required: true },
      { kind: 'switch', id: 'notify', label: 'Notify when complete', defaultValue: true },
      { kind: 'danger-action', id: 'run', label: 'Run', confirmMessage: 'Run task?' },
      { kind: 'danger-action', id: 'slow', label: 'Download', confirmMessage: 'Download?', cancellable: true },
    ] },
  ] }, values: { info: 'ok' }, editableFields: ['one', 'two', 'keyFile', 'info', 'undeclared'],
    actionDraftKeys: { argument: 'argument-1' }, baselineSnapshot: { preserved: true } };
  const reads: string[] = [], actions: unknown[] = [];
  const plugin: SourcePlugin = { manifest: { id: 'test-source', version: '1.0.0', slot: 'source', name: 'Test',
    sourceCapabilities: ['declarativeAdmin', 'vfs'] }, async connect() {
    return { serverId: 'server', serverName: 'Server', playable: true, signOut: async () => {},
      loadAdminState: async () => state,
      listDirectory: async path => {
        reads.push(path);
        if (path === '/dir') return [{ kind: 'file', name: 'Key', path: '/dir/key' }];
        return [{ kind: 'directory', name: 'Directory', path: '/dir' }, { kind: 'file', name: 'File', path: '/file' }];
      },
      saveAdminState: async (changes, baseline) => {
        assert.deepEqual(baseline, { preserved: true });
        return { ...state, values: { ...state.values, ...changes } };
      },
      performAdminAction: async (id, values, _, operation) => {
        if (id === 'slow') {
          assert.ok(operation);
          assert.match(operation.id, /^[\da-f]{32}$/);
          await new Promise<void>(resolve => operation.signal.addEventListener('abort', () => resolve(), { once: true }));
          return { outcome: 'blocked', message: 'Cancelled' };
        }
        assert.equal(operation, undefined);
        actions.push([id, values]);
        return { outcome: 'completed', message: 'Done' };
      },
    };
  } };
  const hub = createLibraryHub([plugin], '1');
  const connect = async () => (await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test', values: {} })).slotId;
  const first = await connect(), second = await connect();
  const a = await hub.loadAdminView(first), b = await hub.loadAdminView(second);
  assert.deepEqual(a.editableFields, ['one', 'two', 'keyFile']);
  assert.deepEqual(a.actionDraftKeys, { argument: 'argument-1' });
  await assert.rejects(hub.saveAdminView(first, a.revision, { argument: 'unconfirmed' }), /forbidden/);
  assert.equal(a.values.notify, true);
  await assert.rejects(hub.browseAdminDirectory(first, a.revision, 'one', '/other'), /forbidden/);
  assert.deepEqual(await hub.browseAdminDirectory(first, a.revision, 'one'), [{ value: '/dir', label: 'Directory' }]);
  await assert.rejects(hub.browseAdminDirectory(first, a.revision, 'two', '/dir'), /forbidden/);
  await assert.rejects(hub.browseAdminDirectory(second, b.revision, 'one', '/dir'), /forbidden/);
  await assert.rejects(hub.browseAdminDirectory(first, a.revision, 'keyFile', '/dir'), /forbidden/);
  assert.deepEqual(await hub.browseAdminDirectory(first, a.revision, 'keyFile'), [
    { value: '/dir', label: 'Directory' }, { value: '/file', label: 'File', kind: 'file' },
  ]);
  await assert.rejects(hub.saveAdminView(first, a.revision, { keyFile: '/dir' }), /forbidden/);
  await assert.rejects(hub.saveAdminView(first, a.revision, { one: '/file' }), /forbidden/);
  await assert.rejects(hub.browseAdminDirectory(first, a.revision, 'keyFile', '/file'), /forbidden/);
  assert.deepEqual(await hub.browseAdminDirectory(first, a.revision, 'keyFile', '/dir'),
    [{ value: '/dir/key', label: 'Key', kind: 'file' }]);
  await assert.rejects(hub.saveAdminView(second, b.revision, { keyFile: '/dir/key' }), /forbidden/);
  await assert.rejects(hub.saveAdminView(first, a.revision, { two: '/dir' }), /forbidden/);
  await assert.rejects(hub.saveAdminView(first, a.revision, { info: 'override' }), /forbidden/);
  await assert.rejects(hub.performAdminAction(first, a.revision, 'run', { one: '/dir' }), /forbidden/);
  await assert.rejects(hub.performAdminAction(first, a.revision, 'run', {}), /invalid-setting/);
  await hub.performAdminAction(first, a.revision, 'run', { argument: 'confirmed' });
  assert.deepEqual(actions, [['run', { argument: 'confirmed' }]]);
  const pending = hub.performAdminAction(first, a.revision, 'slow', { argument: 'confirmed' });
  await assert.rejects(hub.performAdminAction(first, a.revision, 'run', { argument: 'confirmed' }), /forbidden/);
  await assert.rejects(hub.cancelAdminAction(first, b.revision, 'slow'), /configuration-changed/);
  await assert.rejects(hub.cancelAdminAction(second, b.revision, 'slow'), /forbidden/);
  await assert.rejects(hub.cancelAdminAction(first, a.revision, 'run'), /forbidden/);
  await hub.cancelAdminAction(first, a.revision, 'slow');
  assert.equal((await pending).outcome, 'blocked');
  await assert.rejects(hub.cancelAdminAction(first, a.revision, 'slow'), /forbidden/);
  const saved = await hub.saveAdminView(first, a.revision, { one: '/dir', keyFile: '/dir/key' });
  assert.equal(saved.values.one, '/dir');
  assert.equal(saved.values.keyFile, '/dir/key');
  await assert.rejects(hub.saveAdminView(first, saved.revision, { keyFile: '/file' }), /forbidden/);
  await assert.rejects(hub.browseAdminDirectory(first, a.revision, 'one', '/dir'), /configuration-changed/);
  assert.deepEqual(reads, ['/', '/', '/dir']);
});

test('in-process administration validates the original form and sends only the values confirmed at dispatch', async t => {
  const choices = [{ value: 'public', label: 'Public' }, { value: 'private', label: 'Private', disabled: true }];
  const baseline = { revision: 'original' };
  const gate = Promise.withResolvers<void>();
  const received: unknown[] = [];
  async function loadAdminState(): Promise<SourceAdminState> {
    return { schema: { version: 1, sections: [{ id: 'permissions', title: 'Permissions', fields: [
      { id: 'editable', kind: 'switch', label: 'Editable' },
      { id: 'targets', kind: 'multiselect', label: 'Targets', options: choices },
      { id: 'apply', kind: 'danger-action', label: 'Apply', confirmMessage: 'Apply?' },
    ] }] }, values: { editable: false, targets: ['public'] }, editableFields: ['targets'], baselineSnapshot: baseline };
  }
  const plugin: SourcePlugin = {
    manifest: { id: 'editor', name: 'Editor', version: '1.0.0', slot: 'source', sourceCapabilities: ['declarativeAdmin'] },
    async connect() {
      return {
        serverId: 'server', serverName: 'Server', playable: true, async signOut() {},
        loadAdminState,
        async saveAdminState(changes, snapshot) {
          await gate.promise;
          assert.equal(snapshot, baseline);
          received.push(changes);
          return loadAdminState();
        },
        async performAdminAction(_id, values, snapshot) {
          await Promise.resolve();
          assert.equal(snapshot, baseline);
          received.push(values);
          return { outcome: 'completed', message: 'Applied' };
        },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: 'editor', deviceId: 'client', values: {} });
  const view = await hub.loadAdminView(slotId);
  const options = view.schema.sections[0]!.fields[1]!.options!;
  Object.assign(options[1]!, { disabled: false });
  assert.ok(choices[1]!.disabled);
  choices[1]!.disabled = false;
  (view.editableFields as string[]).push('editable');
  await assert.rejects(hub.saveAdminView(slotId, view.revision, { editable: true }), /forbidden/);
  await assert.rejects(hub.saveAdminView(slotId, view.revision, { targets: ['private'] }), /invalid-setting/);
  const edits = { targets: ['public'] };
  const action = hub.performAdminAction(slotId, view.revision, 'apply', edits);
  edits.targets.push('private');
  await action;
  const changes = { targets: ['public'] };
  const saving = hub.saveAdminView(slotId, view.revision, changes);
  changes.targets[0] = 'private';
  gate.resolve();
  await saving;
  assert.deepEqual(received, [{ targets: ['public'] }, { targets: ['public'] }]);
});

test('revoking administration aborts only the owning invocation and discards late results after unlock', async t => {
  const operations: AbortSignal[] = [];
  const completions: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  let user = 0;
  const plugin: SourcePlugin = {
    manifest: { id: 'manager', name: 'Manager', version: '1.0.0', slot: 'source',
      sourceCapabilities: ['declarativeAdmin', 'profileLock'] },
    async connect() {
      return {
        serverId: 'server', serverName: 'Server', userId: 'user-' + ++user, accountKind: 'user', playable: true,
        async signOut() {}, async profileLockEnabled() { return false; }, async setProfileLock() {},
        async verifyProfilePin(pin) { return pin === '7412' ? 'accepted' : 'rejected'; },
        async loadAdminState() {
          return { schema: { version: 1, sections: [{ id: 'tasks', title: 'Tasks', fields: [
            { id: 'install', kind: 'danger-action', label: 'Install', confirmMessage: 'Install?', cancellable: true },
          ] }] }, values: {}, baselineSnapshot: {} };
        },
        async performAdminAction(_action, _values, _baseline, operation) {
          assert.ok(operation);
          operations.push(operation.signal);
          const gate = Promise.withResolvers<void>();
          completions.push(gate);
          await gate.promise;
          return { outcome: 'completed', message: 'Committed' };
        },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1', { storageBackend: createMemoryBackend() });
  t.after(() => hub.close());
  const connect = async () => (await hub.connectSlot({ pluginId: 'manager', deviceId: 'client', values: {} })).slotId;
  const first = await connect(), second = await connect();
  assert.equal(await hub.setProfileLock(first, '7412'), 'accepted');
  const start = async (slot: string) => {
    const { revision } = await hub.loadAdminView(slot);
    const index = operations.length;
    const pending = hub.performAdminAction(slot, revision, 'install', {});
    assert.equal(operations.length, index + 1);
    return { pending, signal: operations[index]!, finish: completions[index]!.resolve, revision };
  };
  const locked = await start(first), independent = await start(second);
  await hub.lockProfiles();
  assert.ok(locked.signal.aborted);
  assert.ok(!independent.signal.aborted);
  assert.equal(await hub.unlockProfile(first, '7412'), 'accepted');
  const later = hub.loadAdminView(first);
  locked.finish();
  await assert.rejects(locked.pending, /forbidden/);
  assert.notEqual((await later).revision, locked.revision);
  independent.finish();
  assert.equal((await independent.pending).outcome, 'completed');
  for (const [owner, revoke] of [
    [first, () => hub.release()],
    [first, () => hub.removeSlot(first)],
    [second, () => hub.setPluginEnabled('manager', false)],
  ] as const) {
    const active = await start(owner);
    const done = revoke();
    assert.ok(active.signal.aborted);
    active.finish();
    await assert.rejects(active.pending, /forbidden/);
    await done;
  }
});

test('TV renders a declared package through the shared form and returns only edits to its owning source', async () => {
  const id = 'a'.repeat(32);
  const plugin: SourcePlugin = { manifest: { id: 'source-mediamanager', name: 'Test', version: '1.0.0', slot: 'source',
    sourceCapabilities: ['declarativeAdmin'] }, connect: connectSource };
  let configuration = { Access: 'private-value', Include: false, PrivateOption: 'retained' };
  const hub = createLibraryHub([plugin], '1', { fetchSource: () => async (url, init) => {
    const path = new URL(String(url));
    if (path.pathname === '/Auth/Keys') return Response.json([]);
    if (path.pathname === '/System/Info/Public') return Response.json({ Id: 'server' });
    if (path.pathname === '/Plugins') {
      assert.equal(path.search, '?includeNodeDetails=true');
      return Response.json([{ Id: id, Name: 'Example', Status: 'Active',
        NodePackage: { extensions: ['configurationPage'], id: 'example', version: '1.0.0', enabled: true, digest: 'c'.repeat(64), settings: [
          { id: 'Access', label: 'Access', kind: 'secret' }, { id: 'Include', label: 'Include', kind: 'switch' },
        ] } }]);
    }
    assert.equal(path.pathname + path.search, '/Plugins/' + id + '/Configuration');
    const tag = configuration.Include ? '"on"' : '"off"';
    if (init?.method === 'POST') {
      assert.equal(new Headers(init.headers).get('if-match'), tag);
      configuration = JSON.parse(String(init.body));
      return new Response(null, { status: 204 });
    }
    return Response.json(configuration, { headers: { ETag: tag } });
  } });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test',
    values: { address: 'https://server.example', loginMethod: 'api-key', apiKey: 'key' } });
  const view = await hub.loadAdminView(slotId, 'plugin:' + id, 'form');
  assert.equal(view.document, undefined);
  assert.deepEqual(view.schema.sections[0]?.fields.map(f => f.kind), ['secret', 'switch', 'switch']);
  assert.doesNotMatch(JSON.stringify(view), /private-value|PrivateOption|retained|cccccc/);
  const saved = await hub.saveAdminView(slotId, view.revision, { Include: true });
  assert.deepEqual(saved.values, { Access: '', 'clearSecret:Access': false, Include: true });
  assert.deepEqual(configuration, { Access: 'private-value', Include: true, PrivateOption: 'retained' });
  const cleared = await hub.saveAdminView(slotId, saved.revision, { 'clearSecret:Access': true });
  assert.deepEqual(cleared.values, { Access: '', Include: true });
  assert.equal(configuration.Access, '');
});

test('TV opens the authorized legacy document as native fields and merges an edit without fetching HTML', async () => {
  const id = 'd'.repeat(32), page = 'html:' + id + ':example';
  let configuration = { Name: 'Old', Enabled: true };
  const plugin: SourcePlugin = { manifest: { id: 'source-mediamanager', name: 'Test', version: '1.0.0', slot: 'source',
    sourceCapabilities: ['declarativeAdmin'] }, connect: connectSource };
  const requests: string[] = [];
  const hub = createLibraryHub([plugin], '1', { fetchSource: () => async (url, init) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    switch (path) {
      case '/Auth/Keys': return Response.json([]);
      case '/System/Info/Public': return Response.json({ Id: 'server' });
      case '/Plugins/' + id + '/ConfigurationPages':
        assert.equal(new URL(String(url)).search, '?installedDigest=' + 'a'.repeat(64) + '&enabled=true');
        return Response.json([{ Name: 'example', DisplayName: 'Example', ContentType: 'text/html', ResourceOnly: false }]);
      case '/Plugins': return Response.json([{ Id: id, Name: 'Example', NodePackage: { extensions: ['configurationPage'], id: 'example', version: '1.0.0', enabled: true, digest: 'a'.repeat(64) } }]);
      case '/Plugins/' + id + '/Configuration': {
        assert.equal(new URL(String(url)).search, '');
        const tag = configuration.Enabled ? '"active"' : '"off"';
        if (init?.method === 'POST') {
          assert.equal(new Headers(init.headers).get('if-match'), tag);
          configuration = JSON.parse(String(init.body));
          return new Response(null, { status: 204 });
        }
        return Response.json(configuration, { headers: { ETag: tag } });
      }
      default: throw new Error('Unexpected request');
    }
  } });
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'test',
    values: { address: 'https://server.example', loginMethod: 'api-key', apiKey: 'key' } });
  const view = await hub.loadAdminView(slotId, page, 'form');
  assert.equal(view.document, undefined);
  assert.deepEqual(view.schema.sections[0]?.fields.map(f => f.kind), ['text', 'switch']);
  await assert.rejects(hub.readAdminResource(slotId, view.revision, 'example.js', 'script'), /forbidden/);
  configuration.Enabled = false;
  const saved = await hub.saveAdminView(slotId, view.revision, { Name: 'New' });
  assert.deepEqual(saved.values, { Name: 'New', Enabled: false });
  await assert.rejects(hub.loadAdminView(slotId, 'html:' + id + ':missing', 'form'), /forbidden/);
  assert.ok(requests.includes('/Plugins/' + id + '/ConfigurationPages'));
  assert.ok(!requests.some(path => path.startsWith('/web/') || path.endsWith('/ConfigurationPage')));
});
