// @ts-check
import { action } from './media-browser-controls.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{ AccessToken: string, AppName: string, DateCreated?: string, DateLastActivity?: string }} Key */

/**
 * Keys have no stable public identifier on several servers. Keep the token-to-row
 * mapping inside this session and give the form only the revision and row index.
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ adminToken?: string, postDeletes?: boolean }} options
 */
export function accessKeys(request, { adminToken, postDeletes = false }) {
  /** @type {Key[]} */
  let previous = [];
  let revision = 0;
  /** @returns {Promise<Key[]>} */
  async function keys() {
    const { Items } = await (await request('Auth/Keys')).json();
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
    const sections = [{ id: 'create', title: 'Create API key', fields: [
      { id: 'application', kind: 'text', label: 'Application name', required: true },
      action('createKey', 'Create API key', 'Grant this application administrator access to the server?'),
    ] }];
    for (const [i, row] of rows.entries()) {
      const title = row.AppName || 'API key';
      const id = 'keyInfo:' + i;
      const active = row.AccessToken === adminToken;
      values[id] = row.DateCreated || '—';
      /** @type {Section} */
      const section = { id: 'key:' + i, title, fields: [
        { id, kind: 'status-card', label: active ? 'Created · current connection' : 'Created' },
        action('revealKey:' + i, 'Show API key', 'Display the administrator key for ' + title + ' on this screen?'),
        ...removable(row) ? [action('revokeKey:' + i, 'Revoke API key',
          'Revoke server access for ' + title + (row.DateCreated ? ' (' + row.DateCreated + ')' : '') + '?')] : [],
      ] };
      sections.push(section);
    }
    previous = rows;
    return { schema: { version: 1, sections }, values, baselineSnapshot: { page: 'keys', revision: ++revision } };
  }

  /** @param {string} id @param {Snapshot} inputs @param {Snapshot} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, inputs, baseline) {
    if (!revision || baseline.revision !== revision) throw Error('configuration-changed');
    if (id === 'createKey') {
      const name = inputs.application;
      if (typeof name !== 'string' || !name.trim() || /[\u0000-\u001f]/.test(name)) throw Error('invalid-setting');
      const result = await request('Auth/Keys?' + new URLSearchParams({ App: name.trim() }), { method: 'POST' });
      // Some servers return no body. Reveal only after an explicit selection on the reloaded list.
      await result.body?.cancel().catch(() => undefined);
      return { outcome: 'completed', message: 'API key created.' };
    }
    const match = /^(revealKey|revokeKey):(\d+)$/.exec(id);
    const target = match && previous[Number(match[2])];
    if (!match || !target || (match[1] === 'revokeKey' && !removable(target))) throw Error('forbidden');
    const current = (await keys()).find(key => key.AccessToken === target.AccessToken);
    if (baseline.revision !== revision || !current || current.AppName !== target.AppName
      || current.DateCreated !== target.DateCreated) throw Error('configuration-changed');
    if (match[1] === 'revealKey') return { outcome: 'completed', message: 'API key', secret: current.AccessToken };
    await request('Auth/Keys/' + encodeURIComponent(current.AccessToken) + (postDeletes ? '/Delete' : ''),
      { method: postDeletes ? 'POST' : 'DELETE' });
    return { outcome: 'completed', message: 'API key revoked.' };
  }

  return { load, act };
}
