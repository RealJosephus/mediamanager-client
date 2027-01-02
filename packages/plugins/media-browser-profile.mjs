// @ts-check
import { localize } from './localize.mjs';
import labels from './media-browser-labels.mjs';
import { accountAdmin } from './media-browser-accounts.mjs';
import { adminGuid } from './media-browser-controls.mjs';
import { personalViewing } from './media-browser-viewers.mjs';

/** @typedef {import('./media-browser-accounts.mjs').User} User */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {string} id @param {string} serverId
 * @param {{ postDeletes?: boolean, queryUser?: boolean, viewingDevice?: string, sharingOnly?(): Promise<boolean>,
 *   reviewConfiguration?: import('./media-browser-admin.mjs').ReviewConfiguration,
 *   history?(): Promise<import('./media-browser-accounts.mjs').HistoryOptions> }} [options]
 * @returns {Pick<import('../plugin-sdk/src/index.ts').SourceSession, 'loadAccountState' | 'performAccountAction' | 'readAccountImage'> | undefined} */
export function accountProfile(request, id, serverId, options = {}) {
  if (!serverId || !adminGuid.test(id) || /^0+$/.test(id.replace(/-/g, ''))) return;
  const sessionId = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36);
  let generation = 0, writing = false;
  /** @type {ReturnType<typeof personalViewing> | undefined} */
  let directory;
  /** @type {{ revision: string, accounts: ReturnType<typeof accountAdmin>, sharing?: ReturnType<typeof personalViewing>,
   * translate: ReturnType<typeof localize>,
   * snapshot: Snapshot, actions: Map<string, Set<string>> } | undefined} */
  let current;

  /** @param {User} user */
  function identity(user) {
    const policy = user?.Policy;
    if (typeof user?.Id !== 'string' || user.Id.replace(/-/g, '').toLowerCase() !== id.replace(/-/g, '').toLowerCase()
      || user.ServerId !== serverId || typeof user.Name !== 'string' || !user.Name.trim()
      || !policy || policy.IsDisabled === true) {
      throw new Error('forbidden');
    }
    return { Id: id, ServerId: serverId, Name: user.Name, PrimaryImageTag: user.PrimaryImageTag, HasPassword: user.HasPassword,
      configured: user.HasConfiguredPassword, administrator: policy.IsAdministrator === true,
      writable: policy.IsAdministrator === true || policy.EnableUserPreferenceAccess === true };
  }

  /** @param {Snapshot} baseline */
  function grant(baseline) {
    if (!current || baseline?.revision !== current.revision || Object.keys(baseline).length !== 1) throw new Error('configuration-changed');
    return current;
  }

  return {
    async loadAccountState(page, locale) {
      const listing = page === 'watch-together';
      if (writing || page && (!options.viewingDevice || !listing && (!directory || !/^watch-together:\d+:\d+$/.test(page)))) {
        throw new Error('forbidden');
      }
      const attempt = ++generation;
      current = undefined;
      if (!page || listing) directory = undefined;
      const record = identity(await (await request('Users/' + id, { cache: 'no-store' })).json());
      // Some servers authorize joining a session independently of editing
      // the profile. Require an explicit adapter capability for that case.
      if (!record.writable && (!options.viewingDevice || !await options.sharingOnly?.())) throw Error('forbidden');
      if (attempt !== generation) throw Error('configuration-changed');
      const tr = localize(labels, locale ?? 'en-US');
      /** @param {User} user */
      function verifyUser(user) {
        const fresh = identity(user);
        if (record.writable && !fresh.writable) throw Error('forbidden');
        if (record.Name !== fresh.Name || record.administrator !== fresh.administrator || record.configured !== fresh.configured ||
          record.HasPassword !== fresh.HasPassword) throw new Error('configuration-changed');
      }
      const accounts = accountAdmin(tr, request, { ...options, currentUser: id, verifyUser });
      const revision = sessionId + '/' + attempt;
      if (page && options.viewingDevice) {
        const sharing = listing ? personalViewing(tr, request, { server: serverId, review: options.reviewConfiguration },
          options.viewingDevice, { account: { id: id.replace(/-/g, '').toLowerCase(), name: record.Name }, scope: attempt,
            async read() {
              const self = await (await request('Users/' + id, { cache: 'no-store' })).json();
              verifyUser(self);
              return self;
            } }) : directory;
        if (!sharing) throw Error('configuration-changed');
        const state = listing ? await sharing.directory() : await sharing.load(page, tr);
        if (attempt !== generation) throw Error('configuration-changed');
        directory = sharing;
        const actions = new Map(state.schema.sections.flatMap(section => section.fields
          .filter(field => field.kind === 'danger-action').map(field => [field.id, new Set()])));
        current = { revision, accounts, sharing, translate: tr, snapshot: state.baselineSnapshot, actions };
        return { ...state, editableFields: [], baselineSnapshot: { revision } };
      }
      if (!record.writable) {
        current = { revision, accounts, translate: tr, snapshot: {}, actions: new Map() };
        return { schema: { version: 1, sections: [{ id: 'account', title: tr('Account name'), fields: [
          { id: 'viewer', kind: 'status-card', label: tr('Username') },
        ] }] }, values: { viewer: record.Name }, editableFields: [], baselineSnapshot: { revision },
          pages: [{ value: 'watch-together', label: tr('Watch together') }] };
      }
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
      current = { revision, accounts, translate: tr, snapshot: { page: 'user:' + id, record, history }, actions };
      return { schema: { version: 1, sections }, values, editableFields: [], baselineSnapshot: { revision },
        ...(options.viewingDevice && { pages: [{ value: 'watch-together', label: tr('Watch together') }] }) };
    },
    async readAccountImage(baseline, field) {
      const { accounts, snapshot, sharing } = grant(baseline);
      if (sharing || !snapshot.record) throw Error('forbidden');
      const image = await accounts.readImage(snapshot, field);
      grant(baseline);
      return image;
    },
    async performAccountAction(action, inputs, baseline) {
      const { accounts, snapshot, actions, sharing, translate } = grant(baseline);
      const allowed = actions.get(action);
      if (writing || !allowed || Object.keys(inputs).some(key => !allowed.has(key))) throw new Error('forbidden');
      writing = true;
      try {
        const consume = () => {
          grant(baseline);
          current = undefined;
        };
        return sharing ? await sharing.act(action, { ...inputs }, snapshot, consume, translate)
          : await accounts.act(action, { ...inputs }, snapshot, consume);
      } finally { writing = false; }
    },
  };
}
