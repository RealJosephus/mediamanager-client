// @ts-check
import { instanceEditor, proxyEditor } from './storage-instances.mjs';
import { mountEditor } from './storage-mounts.mjs';
import { editor, management } from './storage-model.mjs';
import { folderConnection, folderProblem } from './setup-storage.mjs';
import { localize } from '../localize.mjs';
import access from '../access-labels.mjs';
import { action } from '../media-browser-controls.mjs';

/** @typedef {import('./storage-model.mjs').Translate} Translate */
/** @typedef {import('./storage-model.mjs').Editor} Editor */
/** @typedef {import('./storage-model.mjs').Management} Management */
/** @typedef {import('./storage-model.mjs').State} State */
/** @typedef {import('./storage-model.mjs').Target} Target */
/** @typedef {{ page: string, version: string, target: Target, commands: Editor['commands'], consumed: boolean }} Review */
/** @typedef {(path: string, init?: import('../../plugin-sdk/src/index.ts').SourceRequestInit) => Promise<unknown>} Read */

const index = 'storage-connections';
const path = 'Storage/Management';
const quick = 'storage-entry:library-folder';

/** @param {Management} data @param {Translate} tr @param {string} locale */
async function localFolder(data, tr, locale) {
  const form = editor();
  const label = localize(access, locale);
  const { fields, prepare } = await folderConnection(data, 'local', tr, locale);
  const help = label('Use the path on the server. In Docker, enter the path inside the container. For network storage, choose its service or a mounted folder.');
  const title = label('Check access and connect read-only');
  form.sections.push({ id: 'connect', title: tr('Local folder'), fields: [
    ...fields.map(field => ({ ...field, description: help })),
    action('connectFolder', title, tr('Save this connection on the server?')),
  ] });
  form.commands.set('connectFolder', prepare);
  return form;
}

/** @param {Read} read @returns {NonNullable<import('../media-browser-admin.mjs').AdminExtension['pages']>} */
export function storageManagement(read) {
  let sequence = 0;
  /** @type {Map<string, Target>} */
  const links = new Map();
  let removed = '';
  /** @type {Review | undefined} */
  let active;
  /** @param {Management} data @param {Translate} tr @param {string} page @returns {State} */
  function menu(data, tr, page) {
    links.clear();
    removed = '';
    /** @type {import('../../plugin-sdk/src/index.ts').UiSchemaOption[]} */
    const pages = [];
    /** @param {Target} target @param {string} label */
    function add(target, label) {
      const value = 'storage-entry:' + ++sequence;
      links.set(value, target);
      pages.push({ value, label });
    }
    for (const row of data.types) add({ kind: 'instance', type: row.type }, tr('Add {type}', { type: row.label }));
    for (const { id, type, available, editable } of data.instances) {
      if (editable) add({ kind: 'instance', type, id },
        [id, type, !available && tr('Storage instance unavailable')].filter(Boolean).join(' · '));
    }
    if (data.instances.some(row => row.editable && row.available)) add({ kind: 'mount' }, tr('Add mount'));
    for (const row of data.mounts) {
      if (row.editable) add({ kind: 'mount', id: row.path }, tr('Mount') + ' · ' + (row.identityRoot || row.path) + ' · ' + row.instanceId);
    }
    add({ kind: 'proxy' }, tr('Add streaming proxy'));
    for (const profile of data.streamProxy.profiles) {
      add({ kind: 'proxy', id: profile.id }, tr('Streaming proxy') + ' · ' + profile.id + ' · ' + profile.url);
    }
    return { schema: { version: 1, sections: [{ id: 'connections', title: tr('Storage connections'),
      fields: [{ id: 'guide', kind: 'status-card', label: tr('Storage connections') }] }] },
      pages, values: { guide: tr('Add a connection, then mount a folder. Check access and choose a streaming proxy in Storage.') },
      baselineSnapshot: { page } };
  }
  return {
    link: tr => ({ value: index, label: tr('Storage connections') }),
    firstLibraryHelp: locale => localize(access, locale)('If your folder is missing, choose Connect a folder for a local disk or Storage connections for a network service.'),
    libraryLinks: (tr, locale) => [
      { value: quick, label: localize(access, locale)('Connect a folder') },
      { value: index, label: tr('Storage connections') },
    ],
    owns: page => page === index || page.startsWith('storage-entry:'),
    async load(page, tr, locale) {
      active = undefined;
      const data = management(await read(path));
      if (page === index) return menu(data, tr, page);
      if (page === removed) {
        return { schema: { version: 1, sections: [{ id: 'removed', title: tr('Storage connections'),
          fields: [{ id: 'saved', kind: 'status-card', label: tr('Storage settings saved.') }] }] },
          values: { saved: tr('Return to the list to select another connection.') }, baselineSnapshot: { page } };
      }
      const target = page === quick ? { kind: /** @type {const} */ ('folder') } : links.get(page);
      if (!target) throw Error('configuration-changed');
      const form = target.kind === 'folder' ? await localFolder(data, tr, locale)
        : target.kind === 'instance' ? await instanceEditor(data, target, tr, locale)
        : target.kind === 'proxy' ? proxyEditor(data, target, tr) : mountEditor(data, target, tr);
      for (const section of form.sections) {
        if (!section.fields.some(field => field.kind === 'danger-action')) continue;
        for (const field of section.fields) {
          if (['text', 'number', 'select', 'switch', 'multiselect', 'record-list'].includes(field.kind)
            && !field.id.startsWith('clear.') && !field.id.startsWith('permission.')) {
            form.draftKeys[field.id] = page + '.' + field.id;
          }
        }
      }
      active = { page, version: data.revision, target, commands: form.commands, consumed: false };
      return { schema: { version: 1, sections: form.sections }, values: form.values,
        actionDraftKeys: form.draftKeys, baselineSnapshot: { page, review: active } };
    },
    async act(id, inputs, baseline, tr) {
      const review = active;
      if (!review || baseline.review !== review || review.consumed || review.page !== baseline.page) throw Error('configuration-changed');
      const command = review.commands.get(id);
      if (!command) throw Error('forbidden');
      const change = command(inputs);
      review.consumed = true;
      const current = management(await read(path).catch(error => {
        review.consumed = false;
        throw error;
      }));
      if (active !== review || current.revision !== review.version) throw Error('configuration-changed');
      if (change.body.action === 'remove-proxy' && (change.body.id === current.streamProxy.selected ||
        change.body.id === current.matroskaProxy?.profile)) throw Error('configuration-changed');
      let reply;
      try {
        reply = await read(path, {
          method: 'POST', body: JSON.stringify({ ...change.body, revision: current.revision }), timeoutMs: 120000,
        });
      } catch (error) {
        // The server rejected the submitted values without committing them.
        // A transport failure leaves the outcome unknown and needs a new review.
        const message = review.target.kind === 'folder' && folderProblem(error, tr);
        if (message) {
          review.consumed = false;
          return { outcome: 'blocked', message, refresh: false };
        }
        if (/** @type {{status?:number}} */ (error)?.status === 400) {
          review.consumed = false;
          throw Error('invalid-setting');
        }
        throw error;
      }
      const saved = management(reply);
      if (saved.revision === current.revision || !change.verify(saved)) throw Error('configuration-changed');
      if (active === review && review.target.kind !== 'folder') {
        if (change.next) links.set(review.page, change.next);
        else if (review.target.kind === 'mount' && !review.target.id) {
          const created = saved.mounts.find(row => row.identityRoot === change.body.identityRoot && row.purpose === change.body.purpose);
          if (!created) throw Error('configuration-changed');
          links.set(review.page, { kind: 'mount', id: created.path });
        } else { links.delete(review.page); removed = review.page; }
      }
      return { outcome: 'completed', message: tr('Storage settings saved.'),
        returnToParent: !review.target.id || removed === review.page };
    },
  };
}
