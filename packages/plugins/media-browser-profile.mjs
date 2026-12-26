// @ts-check
import { localize } from './localize.mjs';
import labels from './media-browser-labels.mjs';
import { accountAdmin } from './media-browser-accounts.mjs';
import { adminGuid } from './media-browser-controls.mjs';

/** @typedef {import('./media-browser-accounts.mjs').User} User */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {string} id @param {string} serverId
 * @param {{ postDeletes?: boolean, reviewConfiguration?: import('./media-browser-admin.mjs').ReviewConfiguration,
 *   history?(): Promise<import('./media-browser-accounts.mjs').HistoryOptions> }} [options]
 * @returns {Pick<import('../plugin-sdk/src/index.ts').SourceSession, 'loadAccountState' | 'performAccountAction' | 'readAccountImage'> | undefined} */
export function accountProfile(request, id, serverId, options = {}) {
  if (!serverId || !adminGuid.test(id) || /^0+$/.test(id.replace(/-/g, ''))) return;
  const sessionId = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36);
  let generation = 0, writing = false;
  /** @type {{ revision: string, accounts: ReturnType<typeof accountAdmin>, snapshot: Snapshot, actions: Map<string, Set<string>> } | undefined} */
  let current;

  /** @param {User} user */
  function identity(user) {
    const policy = user?.Policy;
    if (typeof user?.Id !== 'string' || user.Id.replace(/-/g, '').toLowerCase() !== id.replace(/-/g, '').toLowerCase()
      || user.ServerId !== serverId || typeof user.Name !== 'string' || !user.Name.trim()
      || !policy || policy.IsDisabled === true || !(policy.IsAdministrator === true || policy.EnableUserPreferenceAccess === true)) {
      throw new Error('forbidden');
    }
    return { Id: id, ServerId: serverId, Name: user.Name, PrimaryImageTag: user.PrimaryImageTag, HasPassword: user.HasPassword,
      configured: user.HasConfiguredPassword, administrator: policy.IsAdministrator === true };
  }

  /** @param {Snapshot} baseline */
  function grant(baseline) {
    if (!current || baseline?.revision !== current.revision || Object.keys(baseline).length !== 1) throw new Error('configuration-changed');
    return current;
  }

  return {
    async loadAccountState(page, locale) {
      if (page != null && page !== '' || writing) throw new Error('forbidden');
      const attempt = ++generation;
      current = undefined;
      const record = identity(await (await request('Users/' + id, { cache: 'no-store' })).json());
      const tr = localize(labels, locale ?? 'en-US');
      /** @param {User} user */
      function verifyUser(user) {
        const fresh = identity(user);
        if (record.Name !== fresh.Name || record.administrator !== fresh.administrator || record.configured !== fresh.configured ||
          record.HasPassword !== fresh.HasPassword) throw new Error('configuration-changed');
      }
      const accounts = accountAdmin(tr, request, { ...options, currentUser: id, verifyUser });
      /** @type {Record<string, unknown>} */
      const values = {};
      const sections = accounts.controls(id, record.Name, values, record.PrimaryImageTag)
        .filter(group => group.id === 'profileImage' || group.id === 'password'
          || group.id === 'reset' && !record.administrator && record.configured === true)
        .map(group => ({ ...group, fields: group.fields.filter(field => field.id !== 'currentPassword' || record.configured !== false) }));
      delete values.accountName;
      if (record.configured === false) delete values.currentPassword;
      const history = await accounts.historyControls(record.Name, sections);
      if (attempt !== generation) throw new Error('configuration-changed');
      // Capture the exact actions shown on this form. User IDs, privileges and
      // the original image revision never come from the UI.
      /** @type {Map<string, Set<string>>} */
      const actions = new Map();
      for (const { fields } of sections) {
        for (const field of fields) if (field.kind === 'danger-action') {
          actions.set(field.id, new Set(field.attachment ? [field.id] : fields.filter(f => f.kind === 'secret').map(f => f.id)));
        }
      }
      const revision = sessionId + '/' + attempt;
      current = { revision, accounts, snapshot: { page: 'user:' + id, record, history }, actions };
      return { schema: { version: 1, sections }, values, editableFields: [], baselineSnapshot: { revision } };
    },
    async readAccountImage(baseline, field) {
      const { accounts, snapshot } = grant(baseline);
      const image = await accounts.readImage(snapshot, field);
      grant(baseline);
      return image;
    },
    async performAccountAction(action, inputs, baseline) {
      const { accounts, snapshot, actions } = grant(baseline);
      const allowed = actions.get(action);
      if (writing || !allowed || Object.keys(inputs).some(key => !allowed.has(key))) throw new Error('forbidden');
      writing = true;
      try {
        return await accounts.act(action, { ...inputs }, snapshot, () => {
          grant(baseline);
          current = undefined;
        });
      } finally { writing = false; }
    },
  };
}
