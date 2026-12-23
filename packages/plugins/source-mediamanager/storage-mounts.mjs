// @ts-check
import { action } from '../media-browser-controls.mjs';
import { checkedWrites, editor, rights, text } from './storage-model.mjs';

/** @typedef {import('./storage-model.mjs').Translate} Translate */
/** @typedef {import('./storage-model.mjs').Field} Field */
/** @typedef {import('./storage-model.mjs').Management} Management */
/** @typedef {import('./storage-model.mjs').Target} Target */

/** @param {string} value */
function pathStyle(value) {
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/\/[^\\/]+[\\/][^\\/]+)/.test(value)) return 'windows';
  if (value.startsWith('/')) return 'posix';
  try {
    const url = new URL(value);
    if (url.host && !url.search && !url.hash && !url.username && !url.password) return 'uri';
  } catch { /* Missing path type. */ }
  throw Error('invalid-setting');
}

/** @param {Management} data @param {Target} target @param {Translate} tr */
export function mountEditor(data, target, tr) {
  const form = editor();
  const current = data.mounts.find(row => row.path === target.id);
  if (target.id && !current?.editable) throw Error('configuration-changed');
  const choices = data.instances.filter(row => row.available && row.editable);
  const title = current?.identityRoot || current?.path || tr('Add mount');
  /** @type {Field[]} */
  const fields = [];
  if (!choices.length) {
    fields.push({ id: 'unavailable', kind: 'status-card', label: tr('Storage instance unavailable') });
    form.values.unavailable = tr('Add an available connection before mounting a folder.');
  } else {
    if (!current) {
      fields.push({ id: 'identityRoot', kind: 'text', label: tr('Library path'), required: true,
        description: tr('Enter the original Windows path, POSIX path or source URL. Do not include credentials.') },
      { id: 'purpose', kind: 'select', label: tr('Mount purpose'), required: true,
        options: [{ value: 'library', label: tr('Media files') }, { value: 'metadata', label: tr('Metadata') }] },
      { id: 'returnAccess', kind: 'text', label: tr('Return access plan'), required: true, multiline: true,
        description: tr('Describe how the original server can reach this path after migration.') });
      Object.assign(form.values, { identityRoot: '', purpose: 'library', returnAccess: '' });
      if (data.libraryRoots !== null) {
        fields.push({ id: 'libraryRoots', kind: 'status-card', label: tr('Imported media roots'),
          visibleWhen: { fieldId: 'purpose', equals: 'library' } });
        form.values.libraryRoots = [tr('Choose a folder under an imported media root or enter a source URL.'), ...data.libraryRoots].join('\n');
      }
    } else {
      fields.push({ id: 'mapping', kind: 'status-card', label: tr('Library path') });
      form.values.mapping = [current.identityRoot, current.path, current.returnAccess].filter(Boolean).join('\n');
    }
    const selected = choices.find(item => item.id === current?.instanceId) ?? (!current && choices[0]);
    const options = choices.map(item => ({ value: item.id, label: item.id + ' · ' + item.type }));
    if (!selected) options.unshift({ value: '@choose', label: tr('Choose a connection') });
    fields.push({ id: 'instance', label: tr('Storage connection'), kind: 'select', required: true, options },
      { id: 'root', kind: 'text', label: tr('Folder within the connection'), required: true,
        description: tr('Use / for the connection root or a path such as /Movies.') },
      current?.pinned ? { id: 'fixedComparison', kind: 'status-card', label: tr('Path matching') } :
      { id: 'comparison', kind: 'select', label: tr('Path matching'), required: true,
        options: [...!current ? [{ value: 'auto', label: tr('Automatic') }] : [],
          { value: 'sensitive', label: tr('Case sensitive') }, { value: 'insensitive', label: tr('Case insensitive') }] });
    Object.assign(form.values, { instance: selected ? selected.id : '@choose', root: current?.root ?? '/',
      comparison: !current ? 'auto' : current.caseSensitive ? 'sensitive' : 'insensitive' });
    if (current?.pinned) {
      form.values.fixedComparison = current.caseSensitive ? tr('Case sensitive') : tr('Case insensitive');
      delete form.values.comparison;
    }
    for (const [index, instance] of choices.entries()) {
      const id = 'permission.' + index;
      const visibleWhen = { fieldId: 'instance', equals: instance.id };
      if (instance.writes.length) {
        fields.push({ ...rights(instance.writes, tr), id, visibleWhen });
        form.values[id] = instance.id === current?.instanceId ? current.writes : [];
      } else {
        fields.push({ id, kind: 'status-card', label: tr('Write permissions'), visibleWhen });
        form.values[id] = tr('Read only');
      }
    }
    fields.push(action('saveMount', tr('Save mount'), current
      ? tr('Apply to {name}? Changing the destination resets its delivery rules.', { name: title })
      : tr('Make this location available to the server with the selected permissions?')));
    form.commands.set('saveMount', input => {
      const values = { ...form.values, ...input };
      const index = choices.findIndex(item => item.id === values.instance);
      const instance = choices[index];
      const { root } = values;
      const comparison = current?.pinned ? current.caseSensitive ? 'sensitive' : 'insensitive' : values.comparison;
      if (!instance || !text(root) || !root.startsWith('/') || /[\\\0]/.test(root)
        || root.split('/').some(part => part === '.' || part === '..')) throw Error('invalid-setting');
      const path = '/' + root.split('/').filter(Boolean).join('/');
      const writes = instance.writes.length ? checkedWrites(values['permission.' + index], instance.writes) : [];
      const identityRoot = current?.identityRoot ?? values.identityRoot;
      const purpose = current?.purpose ?? values.purpose;
      const returnAccess = current?.returnAccess ?? values.returnAccess;
      if (!text(identityRoot) || typeof returnAccess !== 'string' || !returnAccess.trim()
        || purpose !== 'library' && purpose !== 'metadata' || comparison !== 'sensitive' && comparison !== 'insensitive'
        && (current || comparison !== 'auto')) throw Error('invalid-setting');
      const style = current?.style ?? pathStyle(identityRoot);
      if (!current && style !== 'uri' && purpose === 'library' && data.libraryRoots !== null && !data.libraryRoots.length) {
        throw Error('invalid-setting');
      }
      const caseSensitive = comparison === 'auto' ? style !== 'windows' : comparison === 'sensitive';
      const instanceId = instance.id;
      const change = current ? { action: 'update-mount', path: current.path }
        : { action: 'create-mount', identityRoot, purpose, style, returnAccess };
      return { body: { ...change, instanceId, root: path, caseSensitive, writes },
        verify: saved => saved.mounts.some(row => (current ? row.path === current.path :
          row.identityRoot === identityRoot && row.purpose === purpose) && row.instanceId === instanceId && row.root === path
          && row.caseSensitive === caseSensitive && row.writes.length === writes.length && writes.every(name => row.writes.includes(name))),
        next: current ? target : undefined };
    });
  }
  form.sections.push({ id: 'mount', title, fields });
  if (current?.removable) {
    form.sections.push({ id: 'detach', title: tr('Remove mount'), fields: [
      action('removeMount', tr('Remove mount'), tr('Detach {name}? Existing library entries may become unavailable. No files will be deleted.', { name: title })),
    ] });
    form.commands.set('removeMount', () => ({ body: { action: 'remove-mount', path: current.path },
      verify: saved => !saved.mounts.some(row => row.path === current.path) }));
  }
  return form;
}
