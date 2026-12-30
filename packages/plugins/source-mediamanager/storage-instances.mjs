// @ts-check
import { action } from '../media-browser-controls.mjs';
import { packageSettings } from './node-settings.mjs';
import { checkedWrites, editor, privateChange, privateInput, proxyAddress, record, rights, text, validId } from './storage-model.mjs';

/** @typedef {import('./storage-model.mjs').Translate} Translate */
/** @typedef {import('./storage-model.mjs').Field} Field */
/** @typedef {import('./storage-model.mjs').Management} Management */
/** @typedef {import('./storage-model.mjs').Target} Target */
/** @typedef {import('./storage-model.mjs').Values} Values */

/** @param {unknown} value @param {readonly {id: string}[]} rows */
function newId(value, rows) {
  if (!validId(value) || rows.some(row => row.id === value)) throw Error('invalid-setting');
  return value;
}

/** @param {ReturnType<typeof import('../localize.mjs').localize>} tr @returns {Field} */
function identifier(tr) {
  return { id: 'name', kind: 'text', label: tr('Connection ID'), required: true,
    description: tr('Use up to 48 letters, digits, underscores or hyphens. Start with a letter or digit.') };
}

/** @param {Field} field @param {unknown} raw */
function valueOf(field, raw) {
  if (field.kind !== 'rule-io') return raw;
  if (typeof raw !== 'string') throw Error('invalid-setting');
  try { return JSON.parse(raw); } catch { throw Error('invalid-setting'); }
}

/** @param {Management} data @param {Target} target @param {ReturnType<typeof import('../localize.mjs').localize>} tr @param {string} locale */
export async function instanceEditor(data, target, tr, locale) {
  const instance = data.instances.find(item => item.id === target.id);
  if (target.id && (!instance?.editable || instance.type !== target.type)) throw Error('configuration-changed');
  const provider = data.types.find(row => row.type === target.type);
  if (!provider) throw Error('configuration-changed');
  const form = editor();
  const assigned = new Set(instance?.assigned ?? []);
  const document = { ...provider.defaults, ...instance?.values };
  for (const field of provider.fields) {
    if (!record(field) || !text(field.id)) throw Error('response');
    if (field.kind === 'secret') {
      if (Object.hasOwn(document, field.id)) throw Error('response');
      document[field.id] = '';
    } else if (/(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key)$/i.test(field.id)) {
      throw Error('response');
    }
  }
  // Only translate the standard English terms. A provider's own localized
  // text is final, even when it happens to match a message in our catalog.
  const terms = new Set(['Server URL', 'Username', 'Password', 'API token', 'Folder password',
    'Request timeout (ms)', 'Items per page', 'Maximum response size (bytes)']);
  const declarations = provider.fields.map(field => record(field) && typeof field.label === 'string' && terms.has(field.label)
    ? { ...field, label: tr(field.label) } : field);
  const settings = await packageSettings(declarations, document, true, locale, async () => { throw Error('response'); });
  const credentials = settings.fields.filter(field => field.kind === 'secret');
  if ([...assigned].some(key => !credentials.some(field => field.id === key))
    || provider.required.some(key => !settings.fields.some(field => field.id === key))
    || provider.scope.some(key => !settings.fields.some(field => field.id === key && field.kind !== 'secret'))) throw Error('response');
  const type = provider.label;
  const title = instance ? instance.id + ' · ' + type : tr('Add {type}', { type });
  /** @type {Field[]} */
  const fields = instance ? [] : [identifier(tr)];
  if (!instance) form.values.name = '';
  for (const source of settings.fields) {
    const id = 'setting.' + source.id;
    const field = { ...source, id, required: provider.required.includes(source.id) };
    if (source.kind === 'secret') {
      privateInput(form, field, assigned.has(source.id), tr, fields);
    } else {
      fields.push(field);
      const value = document[source.id];
      const typed = settings.editors.get(source.id);
      form.values[id] = typed ? typed.value : source.kind === 'rule-io' ? JSON.stringify(value, null, 2) : value;
    }
  }
  if (provider.permissions.length) {
    fields.push(rights(provider.permissions, tr));
    form.values.rights = instance?.permissions ?? [];
  }
  if (instance && assigned.size && provider.scope.length) {
    fields.push({ id: 'scopeNotice', kind: 'status-card', label: tr('Changing the destination') });
    form.values.scopeNotice = tr('Re-enter or clear saved credentials if the destination or account changes.');
  }
  const bound = data.mounts.filter(row => row.instanceId === instance?.id);
  if (bound.length) {
    fields.push({ id: 'mounts', kind: 'status-card', label: tr('Affected mounts') });
    form.values.mounts = bound.map(row => row.identityRoot || row.path).join('\n');
  }
  fields.push(action('saveInstance', tr('Save connection'), instance
    ? tr('Apply to {name} and its mounts? A different destination resets their delivery rules.', { name: instance.id })
    : tr('Save this connection on the server?')));
  form.sections.push({ id: 'settings', title, fields });
  form.commands.set('saveInstance', input => {
    const id = instance?.id ?? newId(input.name, data.instances);
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {Record<string, string | null>} */
    const secrets = {};
    for (const field of settings.fields) {
      const key = 'setting.' + field.id, required = provider.required.includes(field.id);
      if (field.kind === 'secret') {
        const change = privateChange(input, key, assigned.has(field.id), required);
        if (change !== undefined) secrets[field.id] = change;
        continue;
      }
      const raw = Object.hasOwn(input, key) ? input[key] : form.values[key];
      const typed = settings.editors.get(field.id);
      const value = typed ? typed.parse(raw) : valueOf(field, raw);
      if (!settings.accepts(field.id, value) || required && typeof value === 'string' && !value.trim()) throw Error('invalid-setting');
      values[field.id] = value;
    }
    const moved = instance && provider.scope.some(key => JSON.stringify(document[key]) !== JSON.stringify(values[key]));
    if (moved && [...assigned].some(key => !Object.hasOwn(secrets, key))) throw Error('invalid-setting');
    const permissions = checkedWrites(input.rights ?? form.values.rights ?? [], provider.permissions);
    const type = provider.type;
    return {
      body: { action: instance ? 'update-instance' : 'create-instance', id, type, values, secrets, permissions },
      next: { kind: 'instance', id, type },
      verify(current) {
        const saved = current.instances.find(row => row.id === id && row.type === type);
        return !!saved?.available && Object.keys(values).every(key => JSON.stringify(saved.values[key]) === JSON.stringify(values[key]))
          && JSON.stringify(saved.permissions) === JSON.stringify(permissions)
          && credentials.every(({ id }) => saved.assigned.includes(id) === (Object.hasOwn(secrets, id) ? secrets[id] !== null : assigned.has(id)));
      },
    };
  });
  if (instance && !bound.length) {
    form.sections.push({ id: 'remove', title: tr('Remove connection'), fields: [
      action('removeInstance', tr('Remove connection'), tr('Remove {name} and its credentials? Files are left in place.', { name: instance.id })),
    ] });
    form.commands.set('removeInstance', () => ({
      body: { action: 'remove-instance', id: instance.id },
      verify: current => !current.instances.some(item => item.id === instance.id),
    }));
  }
  return form;
}

/** @param {Management} data @param {Target} target @param {Translate} tr */
export function proxyEditor(data, target, tr) {
  const profile = data.streamProxy.profiles.find(row => row.id === target.id);
  if (target.id && !profile) throw Error('configuration-changed');
  const form = editor();
  /** @type {Field[]} */
  const fields = profile ? [] : [identifier(tr)];
  if (!profile) form.values.name = '';
  fields.push({ id: 'url', label: tr('Proxy URL'), kind: 'text', format: 'url', required: true });
  form.values.url = profile?.url ?? '';
  privateInput(form, { id: 'signingSecret', kind: 'secret', label: tr('Signing key'), required: true,
    description: tr('Enter the key shared with the proxy. Use at least 16 characters.') }, !!profile, tr, fields);
  privateInput(form, { id: 'sealingSecret', kind: 'secret', label: tr('Separate encryption key'),
    description: tr('Only needed when the proxy uses a separate encryption key.') }, !!profile?.separateKey, tr, fields);
  fields.push(action('saveProxy', tr('Save proxy'), tr('Save these proxy settings on the server? Re-enter keys when changing the address.')));
  form.sections.push({ id: 'settings', title: profile?.id ?? tr('Add streaming proxy'), fields });
  form.commands.set('saveProxy', input => {
    const id = profile?.id ?? newId(input.name, data.streamProxy.profiles);
    const url = proxyAddress(input.url ?? profile?.url);
    const signingSecret = privateChange(input, 'signingSecret', !!profile, true);
    const sealingSecret = privateChange(input, 'sealingSecret', !!profile?.separateKey, false);
    if (!url || signingSecret && signingSecret.length < 16 || sealingSecret && sealingSecret.length < 16 ||
      url !== profile?.url && (!signingSecret || profile?.separateKey && sealingSecret === undefined)) throw Error('invalid-setting');
    const separateKey = sealingSecret === undefined ? profile?.separateKey ?? false : sealingSecret !== null;
    return { body: { action: profile ? 'update-proxy' : 'create-proxy', id, url, secrets: { signingSecret, sealingSecret } },
      next: { kind: 'proxy', id },
      verify: current => current.streamProxy.profiles.some(row => row.id === id && row.url === url && row.separateKey === separateKey) };
  });
  if (profile) {
    const uses = [];
    if (profile.id === data.streamProxy.selected) uses.push(tr('Streaming proxy'));
    if (profile.id === data.matroskaProxy?.profile) uses.push(tr('MKV track filtering proxy'));
    form.sections.push({ id: 'remove', title: tr('Remove proxy'), fields: uses.length
      ? [{ id: 'active', kind: 'status-card', label: tr.list(uses) }]
      : [action('removeProxy', tr('Remove proxy'), tr('Remove {name} and its saved keys?', { name: profile.id }))] });
    if (uses.length) form.values.active = tr('Disable this proxy or select another one before removing it.');
    else form.commands.set('removeProxy', () => ({
      body: { action: 'remove-proxy', id: profile.id },
      verify: current => !current.streamProxy.profiles.some(row => row.id === profile.id),
    }));
  }
  return form;
}
