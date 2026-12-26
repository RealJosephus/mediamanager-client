// @ts-check
import { action } from './media-browser-controls.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{ AccessToken: string, AppName: string, DateCreated?: string, DateLastActivity?: string }} Key */

/**
 * Keys have no stable public identifier on several servers. Keep the token-to-row
 * mapping inside this session and give the form only the revision and row index.
 * @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ adminToken?: string, postDeletes?: boolean }} options
 */
export function accessKeys(tr, request, { adminToken, postDeletes = false }) {
  /** @type {WeakMap<Snapshot, Key[]>} */
  const revisions = new WeakMap();
  /** @returns {Promise<Key[]>} */
  async function keys() {
    const { Items } = await (await request('Auth/Keys', { cache: 'no-store' })).json();
    if (!Array.isArray(Items) || Items.some(key => typeof key?.AccessToken !== 'string' || !key.AccessToken
      || typeof key.AppName !== 'string') || new Set(Items.map(key => key.AccessToken)).size !== Items.length) throw Error('response');
    return Items;
  }

  /** @param {Key} row */
  function removable(row) {
    return row.AccessToken !== adminToken && /^[\w-]+(?:\.[\w-]+)*$/.test(row.AccessToken);
  }

  /** @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminState>} */
  async function load() {
    const rows = await keys();
    /** @type {Record<string, unknown>} */
    const values = { application: '' };
    /** @type {Section[]} */
    const sections = [{ id: 'create', title: tr('Create API key'), fields: [
      { id: 'application', kind: 'text', label: tr('Application name'), required: true },
      action('createKey', tr('Create API key'), tr('Grant this application administrator access to the server?')),
    ] }];
    for (const [i, row] of rows.entries()) {
      const title = row.AppName || tr('API key');
      const id = 'keyInfo:' + i;
      const active = row.AccessToken === adminToken;
      const created = tr.timestamp(row.DateCreated);
      values[id] = created || '—';
      /** @type {Section} */
      const section = { id: 'key:' + i, title, fields: [
        { id, kind: 'status-card', label: active ? tr('Created · current connection') : tr('Created') },
        action('revealKey:' + i, tr('Show API key'), tr('Display the administrator key for {name} on this screen?', { name: title })),
        ...removable(row) ? [action('revokeKey:' + i, tr('Revoke API key'),
          tr('Revoke server access for {name}?', { name: title + (created ? ' (' + created + ')' : '') }))] : [],
      ] };
      sections.push(section);
    }
    const baselineSnapshot = { page: 'keys' };
    revisions.set(baselineSnapshot, rows);
    return { schema: { version: 1, sections }, values, baselineSnapshot, actionDraftKeys: { application: 'new-key-name' } };
  }

  /** @param {string} id @param {Snapshot} inputs @param {Snapshot} baseline @param {() => void} consume
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, inputs, baseline, consume) {
    const previous = revisions.get(baseline);
    if (!previous) throw Error('configuration-changed');
    function claim() {
      consume();
      revisions.delete(baseline);
    }
    if (id === 'createKey') {
      const name = inputs.application;
      if (typeof name !== 'string' || !name.trim() || /[\u0000-\u001f]/.test(name)) throw Error('invalid-setting');
      claim();
      const result = await request('Auth/Keys?' + new URLSearchParams({ App: name.trim() }), { method: 'POST' });
      // Some servers return no body. Reveal only after an explicit selection on the reloaded list.
      await result.body?.cancel().catch(() => undefined);
      return { outcome: 'completed', message: tr('API key created.') };
    }
    const match = /^(revealKey|revokeKey):(\d+)$/.exec(id);
    const target = match && previous[Number(match[2])];
    if (!match || !target || (match[1] === 'revokeKey' && !removable(target))) throw Error('forbidden');
    const current = (await keys()).find(key => key.AccessToken === target.AccessToken);
    if (!current || current.AppName !== target.AppName
      || current.DateCreated !== target.DateCreated) throw Error('configuration-changed');
    claim();
    if (match[1] === 'revealKey') return { outcome: 'completed', message: tr('API key'), secret: current.AccessToken };
    await request('Auth/Keys/' + encodeURIComponent(current.AccessToken) + (postDeletes ? '/Delete' : ''),
      { method: postDeletes ? 'POST' : 'DELETE' });
    return { outcome: 'completed', message: tr('API key revoked.') };
  }

  return { load, act };
}
