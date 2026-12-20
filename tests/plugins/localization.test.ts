import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { resolveSchemaText, validatePluginManifest } from '../../packages/plugin-sdk/src/index.ts';
import { applyLocaleEnvironment, pluginLabel, supportedLocaleCatalog } from '../../packages/i18n/src/index.ts';
import { createMessageLookup } from '../../packages/plugin-sdk/src/locale.ts';
import adminLabels from '../../packages/plugins/media-browser-labels.mjs';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { localize } from '../../packages/plugins/localize.mjs';

test('shared administrator translations preserve placeholders, user data and server command identifiers', async () => {
  const fields = (text: string) => text.match(/\{\w+\}/g)?.sort() ?? [];
  const dictionary: Record<string, readonly string[]> = adminLabels;
  for (const [source, row] of Object.entries(adminLabels)) {
    assert.equal(row.length, supportedLocaleCatalog.length - 1, source);
    for (const label of row) {
      assert.ok(label.trim(), source);
      assert.deepEqual(fields(label), fields(source), source);
    }
  }
  for (const module of ['accounts', 'admin', 'clients', 'keys', 'libraries', 'logs', 'packages', 'schedules', 'system']) {
    const code = await readFile(new URL('../../packages/plugins/media-browser-' + module + '.mjs', import.meta.url), 'utf8');
    for (const match of code.matchAll(/\btr\('([^']+)'/g)) assert.ok(dictionary[match[1]!], module + ' ' + match[1]);
  }
  const id = 'a'.repeat(32);
  const source = adminOperations(async path => {
    if (path === 'Users') return Response.json([{ Id: id, Name: 'Create account' }]);
    if (path === 'Users/' + id) return Response.json({ Name: '{name}', Configuration: {}, Policy: {} });
    if (path === 'ScheduledTasks/' + id) return Response.json({ Name: 'Daily', State: 'Idle', Triggers: [] });
    throw Error('unexpected path');
  }, 'https://server.example/');
  for (const { value } of supportedLocaleCatalog) {
    const tr = localize(adminLabels, value);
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
    for (const match of code.matchAll(/\btr\('([^']+)'/g)) assert.ok(english[match[1]!], file + ' ' + match[1]);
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
