// @ts-check
import { action, adminGuid } from './media-browser-controls.mjs';
import { readArtwork, uploadImage } from './artwork-data.mjs';
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{ tracks: boolean, search: boolean }} HistoryOptions */
/** @typedef {{ feature: keyof HistoryOptions, path: string, message: string }} HistoryAction */
/** @typedef {{ Id: string, Name: string, ServerId?: string, PrimaryImageTag?: string | null, HasPassword?: boolean, HasConfiguredPassword?: boolean, Policy?: {IsAdministrator?: boolean, IsDisabled?: boolean, EnableUserPreferenceAccess?: boolean}, Configuration?: object }} User */

/** @param {string} id */
function key(id) { return id.replace(/-/g, '').toLowerCase(); }

/** @param {unknown} name */
export function username(name) {
  if (typeof name !== 'string' || name.trim() !== name || !name || /[\u0000-\u001f]/.test(name)) throw new Error('invalid-setting');
  return name;
}

/** @param {string} id @param {string} label @param {boolean} required @returns {Field} */
function secret(id, label, required) { return { id, label, kind: 'secret', required }; }

/**
 * @param {ReturnType<typeof import('./localize.mjs').localize>} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ currentUser?: string, queryUser?: boolean, postDeletes?: boolean, initialPassword?: boolean,
 *   verifyUser?: (user: User) => void, reviewConfiguration?: import('./media-browser-admin.mjs').ReviewConfiguration,
 *   approvals?: ReturnType<typeof import('./quick-connect.mjs').accountApprovals>,
 *   history?(): Promise<HistoryOptions>, accountEditor?: import('./media-browser-admin.mjs').AccountEditor }} options
 */
export function accountAdmin(tr, request, { currentUser, queryUser, postDeletes = false, initialPassword = true, accountEditor, reviewConfiguration, verifyUser, history, approvals }) {
  /** @param {string} id */
  function self(id) { return currentUser !== undefined && key(currentUser) === key(id); }

  /** @returns {Promise<State>} */
  async function index() {
    const rows = await (await request('Users')).json();
    if (!Array.isArray(rows) || rows.some(row => typeof row?.Id !== 'string' || !adminGuid.test(row.Id)
      || typeof row.Name !== 'string' || !row.Name.trim())
      || new Set(rows.map(row => key(row.Id))).size !== rows.length) throw new Error('response');
    const pages = rows.map(row => ({ value: 'user:' + row.Id, label: row.Name }));
    const removable = rows.filter(row => !self(row.Id)).map(row => ({ value: row.Id, label: row.Name }));
    /** @type {Record<string, unknown>} */
    const values = { newUsername: '', ...(initialPassword && { initialPassword: '' }) };
    /** @type {Section[]} */
    const sections = [{ id: 'create', title: tr('Create account'), fields: [
      { id: 'newUsername', kind: 'text', label: tr('New username'), required: true },
      ...(initialPassword ? [secret('initialPassword', tr('Initial password (optional)'), false)] : []),
      action('createUser', tr('Create account'), initialPassword
        ? tr('Create this account? A blank password permits sign-in without a password.')
        : tr('Create a passwordless account? Set a password on the account page after creation.')),
    ] }];
    if (removable.length) {
      Object.assign(values, { deletedUser: removable[0]?.value, confirmName: '' });
      sections.push({ id: 'delete', title: tr('Remove an account'), fields: [
        { id: 'deletedUser', kind: 'select', label: tr('Account to remove'), required: true, options: removable },
        { id: 'confirmName', kind: 'text', label: tr('Type the username to confirm'), required: true },
        action('deleteUser', tr('Delete account'), tr('Permanently remove the selected account and its personal data?')),
      ] });
    }
    return { schema: { version: 1, sections }, pages, values, baselineSnapshot: { page: 'users', removable } };
  }

  /** @param {unknown} tag */
  function imageTag(tag) {
    if (tag == null || tag === '') return '';
    if (typeof tag !== 'string' || !tag.trim()) throw new Error('response');
    return tag;
  }

  /** @param {string} id @param {string} name @param {Record<string, unknown>} values @param {unknown} tag @returns {Section[]} */
  function controls(id, name, values, tag) {
    Object.assign(values, { accountName: name, newPassword: '', repeatPassword: '', ...(self(id) && { currentPassword: '' }) });
    const image = tr('Profile picture'), present = !!imageTag(tag);
    const upload = action('uploadProfileImage', present ? tr('Replace {image}', { image }) : tr('Upload {image}', { image }),
      present ? tr('Replace {image} for {title}?', { image, title: name }) : tr('Add {image} to {title}?', { image, title: name }));
    /** @type {Field[]} */
    const picture = [];
    if (present) picture.push({ id: 'previewProfileImage', kind: 'image-preview', label: image });
    picture.push({ ...upload, attachment: 'image' });
    if (present) picture.push(action('deleteProfileImage', tr('Remove {image}', { image }),
      tr('Remove {image} from {title}?', { image, title: name })));
    return [
      { id: 'identity', title: tr('Account name'), fields: [
        { id: 'accountName', kind: 'text', label: tr('Username'), required: true },
        action('renameUser', tr('Rename account'), tr('Rename {name} on this server?', { name })),
      ] },
      { id: 'profileImage', title: image, fields: picture },
      { id: 'password', title: tr('Change password'), fields: [
        ...(self(id) ? [secret('currentPassword', tr('Current password'), false)] : []),
        secret('newPassword', tr('New password'), true), secret('repeatPassword', tr('Repeat new password'), true),
        action('changePassword', tr('Change password'), tr('Change the password for {name}? Other sessions may be signed out.', { name })),
      ] },
      { id: 'reset', title: tr('Passwordless sign-in'), fields: [
        action('resetPassword', tr('Remove password'), tr('Remove the password for {name}? This permits sign-in without a password.', { name })),
      ] },
    ];
  }

  /** @param {string} name @param {Section[]} sections */
  async function historyControls(name, sections) {
    const supported = await history?.();
    if (!supported?.tracks && !supported?.search) return;
    /** @type {Map<string, HistoryAction>} */
    const actions = new Map();
    const fields = [];
    if (supported.tracks) {
      fields.push(action('clearAudioSelections', tr('Clear audio track choices'), tr('Forget audio track choices for {name} on this server?', { name })),
        action('clearSubtitleSelections', tr('Clear subtitle choices'), tr('Forget subtitle choices for {name} on this server?', { name })));
      actions.set('clearAudioSelections', { feature: 'tracks', path: 'TrackSelections/audio/Delete', message: tr('Saved audio choices cleared.') });
      actions.set('clearSubtitleSelections', { feature: 'tracks', path: 'TrackSelections/subtitles/Delete', message: tr('Saved subtitle choices cleared.') });
    }
    if (supported.search) {
      fields.push(action('clearRecentSearches', tr('Clear recent searches'), tr('Clear recent searches for {name} on this server?', { name })));
      actions.set('clearRecentSearches', { feature: 'search', path: 'RecentlySearched/Delete', message: tr('Recent searches cleared.') });
    }
    sections.push({ id: 'history', title: tr('Account history'), fields });
    return actions;
  }

  /** @param {string} id @param {string} name @returns {Promise<User>} */
  async function current(id, name) {
    if (!adminGuid.test(id) || !name) throw new Error('forbidden');
    const user = await (await request('Users/' + id, { cache: 'no-store' })).json();
    if (typeof user?.Id !== 'string' || key(user.Id) !== key(id) || user.Name !== name) throw new Error('configuration-changed');
    verifyUser?.(user);
    return user;
  }

  /** @param {Snapshot} baseline */
  function profile(baseline) {
    const original = /** @type {User} */ (baseline.record);
    const id = typeof baseline.page === 'string' && baseline.page.startsWith('user:') ? baseline.page.slice(5) : '';
    if (!adminGuid.test(id) || !original?.Name || typeof original.Id !== 'string' || key(original.Id) !== key(id)) throw new Error('forbidden');
    const path = queryUser ? 'UserImage?UserId=' + id : 'Users/' + id + '/Images/Primary';
    return { id, path, name: original.Name, tag: imageTag(original.PrimaryImageTag) };
  }

  /** @param {Snapshot} baseline @param {string} field */
  async function readImage(baseline, field) {
    const { id, path, tag, name } = profile(baseline);
    if (field !== 'previewProfileImage' || !tag) throw new Error('forbidden');
    const verify = async () => {
      if (imageTag((await current(id, name)).PrimaryImageTag) !== tag) throw new Error('configuration-changed');
    };
    await verify();
    const preview = await readArtwork(request, path, tag);
    await verify();
    return preview;
  }

  /** @param {string} operation @param {Snapshot} inputs @param {Snapshot} baseline @param {() => void} ensure */
  async function changeImage(operation, inputs, baseline, ensure) {
    const { id, path, name, tag } = profile(baseline);
    const upload = operation === 'uploadProfileImage';
    if (!upload && !tag) throw new Error('forbidden');
    if (Object.keys(inputs).length !== (upload ? 1 : 0)) throw new Error('invalid-setting');
    const init = upload ? uploadImage(inputs[operation]) : { method: postDeletes ? 'POST' : 'DELETE' };
    const review = await reviewConfiguration?.('Users/' + id);
    const account = review ? /** @type {User} */ (review.document) : await current(id, name);
    if (review) verifyUser?.(account);
    if (typeof account?.Id !== 'string' || key(account.Id) !== key(id) || account.Name !== name ||
        imageTag(account.PrimaryImageTag) !== tag) throw new Error('configuration-changed');
    ensure();
    await (review?.write ?? request)(path + (!upload && postDeletes ? '/Delete' : ''), init);
    const saved = imageTag((await current(id, name)).PrimaryImageTag);
    if (upload ? !saved || saved === tag : !!saved) throw new Error('configuration-changed');
    return { outcome: /** @type {const} */ ('completed'), message: tr('Images updated.') };
  }

  /** @param {string} operation @param {Snapshot} inputs @param {Snapshot} baseline @param {() => void} ensure
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(operation, inputs, baseline, ensure, signal) {
    if (operation === 'approveAccountSignIn' && approvals) {
      const { id } = profile(baseline);
      return approvals.approve(id, /** @type {User} */ (baseline.record), inputs.signInCode, tr, ensure,
        accountEditor?.reviewApproval ?? reviewConfiguration, signal);
    }
    if (operation === 'uploadProfileImage' || operation === 'deleteProfileImage') return changeImage(operation, inputs, baseline, ensure);
    const clear = /** @type {Map<string, HistoryAction> | undefined} */ (baseline.history)?.get(operation);
    if (clear) {
      if (Object.keys(inputs).length) throw new Error('forbidden');
      const { id, name } = profile(baseline);
      if (!(await history?.())?.[clear.feature]) throw new Error('configuration-changed');
      const original = /** @type {User} */ (baseline.record);
      const path = 'Users/' + id;
      const review = await reviewConfiguration?.(path);
      const fresh = review ? /** @type {User} */ (review.document) : await current(id, name);
      if (review) verifyUser?.(fresh);
      if (typeof fresh?.Id !== 'string' || key(fresh.Id) !== key(id) || fresh.Name !== name || fresh.ServerId !== original.ServerId ||
          original.Policy && (fresh.Policy?.IsAdministrator !== original.Policy.IsAdministrator || fresh.Policy?.IsDisabled !== original.Policy.IsDisabled)) {
        throw new Error('configuration-changed');
      }
      ensure();
      await (review?.write ?? request)(path + '/' + clear.path, { method: 'POST' });
      return { outcome: 'completed', message: clear.message };
    }
    if (baseline.page === 'users' && operation === 'createUser') {
      const Name = username(inputs.newUsername);
      if (initialPassword && inputs.initialPassword != null && typeof inputs.initialPassword !== 'string') throw new Error('invalid-setting');
      const body = { Name, ...(initialPassword && inputs.initialPassword ? { Password: inputs.initialPassword } : {}) };
      ensure();
      const user = await (await request('Users/New', { method: 'POST', body: JSON.stringify(body) })).json();
      if (typeof user?.Id !== 'string' || !adminGuid.test(user.Id) || user.Name !== Name) throw new Error('response');
      // Jellyfin 10.11 sets the password on a separately loaded user. Its creation
      // response can still describe the original passwordless object.
      if (body.Password && user.HasPassword !== true && (await current(user.Id, Name)).HasPassword !== true) return {
        outcome: 'blocked', message: tr('The server created the account without the requested password. Set a password on the account page.'), refresh: true,
      };
      return { outcome: 'completed', message: tr('Account created.') };
    }
    if (baseline.page === 'users' && operation === 'deleteUser') {
      const id = inputs.deletedUser;
      const option = Array.isArray(baseline.removable) && baseline.removable.find(row => row.value === id);
      if (!option || typeof id !== 'string' || self(id)) throw new Error('forbidden');
      if (inputs.confirmName !== option.label) throw new Error('invalid-setting');
      await current(id, option.label);
      ensure();
      await request('Users/' + id + (postDeletes ? '/Delete' : ''), { method: postDeletes ? 'POST' : 'DELETE' });
      return { outcome: 'completed', message: tr('Account deleted.') };
    }
    if (typeof baseline.page !== 'string' || !baseline.page.startsWith('user:')
      || !['renameUser', 'changePassword', 'resetPassword'].includes(operation)) throw new Error('forbidden');
    const id = baseline.page.slice(5);
    const original = /** @type {User} */ (baseline.record);
    const path = 'Users/' + id;
    if (operation === 'renameUser') {
      const Name = username(inputs.accountName);
      if (!adminGuid.test(id) || !original?.Name || Name === original.Name) throw new Error('invalid-setting');
      if (accountEditor) await accountEditor.rename(id, original.Name, Name, ensure);
      else {
        const user = await current(id, original.Name);
        if (!user.Configuration) throw new Error('invalid-setting');
        // The rename route replaces preferences and validates both provider IDs on the user policy.
        // Supply the current DTO fields without applying pending edits from the permissions form.
        ensure();
        await request(queryUser ? 'Users?UserId=' + id : path, { method: 'POST', body: JSON.stringify({
          Id: user.Id, Name, Configuration: user.Configuration, Policy: user.Policy ?? null,
        }) });
      }
      await current(id, Name);
      return { outcome: 'completed', message: tr('Account renamed.') };
    }
    const user = await current(id, original?.Name);
    if (original.HasPassword !== user.HasPassword) throw new Error('configuration-changed');
    const reset = operation === 'resetPassword';
    if (!reset && (typeof inputs.newPassword !== 'string' || !inputs.newPassword || inputs.newPassword !== inputs.repeatPassword
      || (self(id) && inputs.currentPassword != null && typeof inputs.currentPassword !== 'string'))) throw new Error('invalid-setting');
    const body = reset ? { ResetPassword: true } : {
      NewPw: inputs.newPassword, ...(self(id) && { CurrentPw: inputs.currentPassword ?? '' }),
    };
    ensure();
    await request(queryUser ? 'Users/Password?UserId=' + id : path + '/Password', { method: 'POST', body: JSON.stringify(body) });
    return { outcome: 'completed', message: reset ? tr('Password removed.') : tr('Password changed.') };
  }

  return { index, controls, historyControls, act, readImage };
}
