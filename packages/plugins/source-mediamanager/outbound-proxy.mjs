// @ts-check
import { configurationEditor } from './configuration-admin.mjs';
import { strongETag, writeConfiguration } from '../media-browser-configuration.mjs';

/** @typedef {import('../media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceAdminState} State */

const page = 'outbound-proxy';
const path = 'System/Configuration/OutboundProxy';
const label = 'Server outbound proxy';
const modes = ['system', 'manual', 'direct'];
const editable = ['mode', 'address', 'exceptions', 'username', 'password', 'forget'];

/** @param {unknown} value */
function address(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)
    || !/^https?:\/\/[^/?#\\@\s]+\/?$/i.test(value) || /:\/?$/.test(value))
    throw Error('invalid-setting');
  let url;
  try { url = new URL(value); } catch { throw Error('invalid-setting'); }
  if (!url.hostname || url.username || url.password || url.port === '0') throw Error('invalid-setting');
  return url.origin;
}

/** @param {import('../media-browser-admin.mjs').AdminRequest} request */
export function outboundProxyEditor(request) {
  const review = configurationEditor(request);
  /** @param {Translate} tr @returns {Promise<State>} */
  async function load(tr) {
    const { document, revisionTag } = await review(path);
    const record = /** @type {Record<string, unknown>} */ (document);
    const { Mode, Url, Bypass, HasCredentials } = record;
    if (typeof Mode !== 'string' || !modes.includes(Mode) || typeof Url !== 'string'
      || !Array.isArray(Bypass) || Bypass.some(value => typeof value !== 'string')
      || typeof HasCredentials !== 'boolean') throw Error('response');
    const endpoint = Url ? address(Url) : '';
    if (Mode === 'manual' && !endpoint) throw Error('response');
    const manual = { visibleWhen: { fieldId: 'mode', equals: 'manual' } };
    /** @type {import('../../plugin-sdk/src/index.ts').UiSchemaField[]} */
    const fields = [
      { id: 'mode', kind: 'select', label: tr('Outbound proxy'), required: true,
        description: Mode === 'manual' ? tr('Saving system or direct mode clears the manual proxy address, exceptions and credentials.')
          : tr('System mode checks the server’s HTTP_PROXY, HTTPS_PROXY and NO_PROXY settings first, then desktop proxy settings.'),
        options: [{ value: 'system', label: tr('Use system proxy') }, { value: 'manual', label: tr('Manual proxy') },
          { value: 'direct', label: tr('Direct connection') }] },
      { id: 'address', kind: 'text', label: tr('HTTP or HTTPS proxy address'), ...manual },
      { id: 'exceptions', kind: 'text', label: tr('Bypass proxy for (comma-separated)'), ...manual,
        description: 'localhost, .example.org, 192.168.0.0/16, [::1]:8080' },
      { id: 'username', kind: 'secret', label: tr('Username'), ...manual,
        description: HasCredentials ? tr('Leave both fields empty to keep the current sign-in for this address.') : tr('Optional sign-in') },
      { id: 'password', kind: 'secret', label: tr('Password'), ...manual },
    ];
    if (HasCredentials) fields.push({ id: 'forget', kind: 'switch', label: tr('Remove saved proxy credentials'), ...manual });
    return { schema: { version: 1, sections: [{ id: 'outbound', title: tr(label), fields }] },
      editableFields: fields.map(field => field.id), values: {
        mode: Mode, address: endpoint, exceptions: Bypass.join(', '), username: '', password: '',
        ...(HasCredentials && { forget: false }),
      }, baselineSnapshot: { page, revisionTag, mode: Mode, address: endpoint, exceptions: Bypass, assigned: HasCredentials } };
  }
  /** @param {State['baselineSnapshot']} form @param {State['values']} changes @param {Translate} tr
   * @param {() => () => void} consume */
  async function save(form, changes, tr, consume) {
    if (form.page !== page || Object.keys(changes).some(key => !editable.includes(key)) ||
        ('forget' in changes && (!form.assigned || typeof changes.forget !== 'boolean'))) throw Error('forbidden');
    const mode = 'mode' in changes ? changes.mode : form.mode;
    if (typeof mode !== 'string' || !modes.includes(mode)) throw Error('invalid-setting');
    const manual = mode === 'manual';
    const endpoint = manual ? address(typeof changes.address === 'string' ? changes.address.trim() : form.address) : '';
    const exceptions = changes.exceptions;
    if (exceptions !== undefined && typeof exceptions !== 'string' ||
      changes.address !== undefined && typeof changes.address !== 'string') throw Error('invalid-setting');
    const bypass = !manual ? [] : typeof exceptions === 'string' ? exceptions.split(/[,\r\n]/).map(s => s.trim()).filter(Boolean) : form.exceptions;
    if (!Array.isArray(bypass) || bypass.length > 256 || bypass.some(value => typeof value !== 'string' ||
      value.length > 512 || /[\s\\?#@%\u0000-\u001f\u007f]/.test(value))) throw Error('invalid-setting');
    const { username = '', password = '', forget } = changes;
    if (typeof username !== 'string' || typeof password !== 'string' ||
        ((username || password) && (!manual || forget || !username.trim() || username.includes(':') ||
          username.length > 1024 || password.length > 4096 || /[\u0000-\u001f\u007f]/.test(username + password))))
      throw Error('invalid-setting');
    const credentials = username ? { Username: username, Password: password }
      : forget || !manual || endpoint !== form.address ? null : undefined;
    const current = await review(path);
    if (current.revisionTag !== form.revisionTag) throw Error('configuration-changed');
    const body = writeConfiguration(path, { Mode: mode, Url: endpoint, Bypass: bypass, Credentials: credentials });
    const reopen = consume();
    let response;
    try { response = await current.write(path, { method: 'POST', body }); }
    catch (error) {
      if (error instanceof Error && ['configuration-changed', 'forbidden', 'unauthorized'].includes(error.message)) throw error;
      if (/** @type {{status?: number}} */ (error)?.status === 400) {
        reopen();
        throw Error('invalid-setting');
      }
      throw Error('configuration-unverified');
    }
    // Two password-only edits have identical public settings. Only the
    // generation returned by this write identifies the expected readback.
    try {
      const committed = strongETag(response);
      if (response.status !== 204 || committed === current.revisionTag) throw Error('response');
      const result = await load(tr), actual = result.baselineSnapshot;
      if (actual.revisionTag !== committed || actual.mode !== mode || actual.address !== endpoint ||
        actual.assigned !== (credentials === undefined ? form.assigned : !!credentials) ||
        JSON.stringify(actual.exceptions) !== JSON.stringify(bypass)) throw Error('response');
      return result;
    } catch { throw Error('configuration-unverified'); }
  }
  return { page, label, load, save };
}
