// @ts-check
import { instanceEditor } from './storage-instances.mjs';
import { management } from './storage-model.mjs';
import { localize } from '../localize.mjs';
import labels from '../media-browser-labels.mjs';
import access from '../access-labels.mjs';
import storage from './storage-labels.mjs';

/** @typedef {import('../media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('../media-browser-access.mjs').Field} Field */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourcePluginFieldValues} Values */

const problems = new Map([
  ['storage_login', 'Storage sign-in failed. Check the credentials and try again.'],
  ['storage_access', 'Allow the server to list this folder and read its files.'],
  ['storage_path', 'Folder not found. Check the path on the server or inside the container.'],
  ['storage_unavailable', 'Cannot reach storage. Check the address and network connection.'],
]);

/** @param {unknown} error @param {(key:string) => string} tr @param {boolean} [local] */
export function folderProblem(error, tr, local = true) {
  const { status, reason } = /** @type {{status?:number,reason?:string}} */ (error ?? {});
  if (!local && status === 422 && reason === 'storage_path') return tr('Folder not found. Check the remote address and path.');
  const message = status === 422 && reason && problems.get(reason);
  return message ? tr(message) : undefined;
}

/** @param {import('./storage-model.mjs').Management} data @param {string} type
 * @param {ReturnType<typeof localize>} tr @param {string} locale */
export async function folderConnection(data, type, tr, locale) {
  const local = type === 'local';
  const form = await instanceEditor(data, { kind: 'instance', type }, tr, locale);
  let n = 1;
  while (data.instances.some(row => row.id === 'media' + n)) n++;
  const name = 'media' + n;
  const fields = form.sections.flatMap(section => section.fields).flatMap(field => {
    if (!field.id.startsWith('setting.') || local && field.id !== 'setting.root') return [];
    if (!['text', 'secret', 'number', 'switch', 'select', 'multiselect'].includes(field.kind)) {
      if (field.required) throw Error('unsupported');
      return [];
    }
    return [{ ...field, ...local && { label: tr('Server folder') },
      ...field.kind !== 'secret' && { defaultValue: form.values[field.id] } }];
  });
  /** @param {import('./storage-model.mjs').Values} values */
  function prepare(values) {
    const create = form.commands.get('saveInstance');
    if (!create) throw Error('response');
    const change = create({ ...values, name, rights: [], ...local && { 'setting.writable': false, 'setting.createRoot': false } });
    const root = local ? values['setting.root'] : '/media/' + name;
    if (typeof root !== 'string' || !root.trim()) throw Error('invalid-setting');
    const windows = /^[a-z]:[\\/]|^\\\\/i.test(root);
    const body = { ...change.body, revision: data.revision, action: 'create-library-source', identityRoot: root,
      style: windows ? 'windows' : 'posix', caseSensitive: !windows, returnAccess: 'Keep this media folder mounted.' };
    /** @param {import('./storage-model.mjs').Management} current */
    const verify = current => change.verify(current) && current.mounts.some(row => row.instanceId === name &&
      row.identityRoot === root && row.purpose === 'library' && !row.writes.length);
    return { body, verify, root };
  }
  return { fields, prepare };
}

/** The temporary session belongs to this flow. Never persist it in a source slot.
 * @param {Request} request @param {string} locale @param {(value:string) => void} setToken */
export function setupStorage(request, locale, setToken) {
  const tr = localize({ ...labels, ...storage, ...access }, locale);
  const route = 'Storage/Management';
  let active = false;
  async function close() {
    if (!active) return;
    active = false;
    try { await request('Sessions/Logout', { method: 'POST', signal: AbortSignal.timeout(5000) }); }
    catch { /* The endpoint may have gone offline. Drop the in-memory token either way. */ }
    finally { setToken(''); }
  }
  /** @param {string} serverId @param {string} username @param {string} password @param {AbortSignal} signal */
  async function authenticate(serverId, username, password, signal) {
    const info = await (await request('System/Info/Public', { signal })).json();
    if (info?.Id !== serverId || info.StartupWizardCompleted !== true) throw Error('configuration-changed');
    const result = await (await request('Users/AuthenticateByName', {
      method: 'POST', signal, body: JSON.stringify({ Username: username, Pw: password }),
    })).json();
    if (result?.ServerId !== serverId || typeof result.AccessToken !== 'string' || !/^[\w.-]+$/.test(result.AccessToken))
      throw Error('configuration-changed');
    setToken(result.AccessToken);
    active = true;
    if (signal.aborted || result.User?.Policy?.IsAdministrator !== true) {
      await close();
      throw Error('forbidden');
    }
  }
  /** @param {AbortSignal} signal */
  async function providers(signal) {
    if (!active) throw Error('unauthorized');
    const data = management(await (await request(route, { signal })).json());
    const options = data.types.map(({ type, label }) => ({ value: type, label: type === 'local' ? tr('Local folder') : label }));
    options.sort((a, b) => Number(b.value === 'local') - Number(a.value === 'local'));
    /** @param {string} type */
    async function open(type) {
      const { fields, prepare } = await folderConnection(data, type, tr, locale);
      /** @param {Values} values @param {AbortSignal} signal */
      async function save(values, signal) {
        const { body, root, verify } = prepare(values);
        let current;
        try {
          current = management(await (await request(route, { method: 'POST', body: JSON.stringify(body), signal })).json());
        } catch (error) {
          if (signal.aborted) throw error;
          const status = /** @type {{status?:number}} */ (error)?.status;
          // A competing administrator can submit identical public settings
          // with different credentials. A rejected write never owns that mount.
          if (status === 409 || status === 412) throw Error('configuration-changed');
          if (status && status >= 400 && status < 500) throw error;
          // Reconcile an unknown outcome without repeating the write. A
          // read can prove a local mount, but only shows whether a secret
          // exists. Have the administrator check that folder explicitly.
          current = management(await (await request(route, { signal })).json());
          if (current.revision === data.revision) throw error;
          if (fields.some(field => field.kind === 'secret' && values[field.id])) throw Error('configuration-changed');
        }
        if (current.revision === data.revision || !verify(current)) throw Error('configuration-changed');
        return root;
      }
      return { fields, save, help: type === 'local' ? undefined : tr('Allow the server to list this folder and read its files.'),
        problem: (/** @type {unknown} */ error) => folderProblem(error, tr, type === 'local') };
    }
    return { options, open };
  }
  return { authenticate, providers, close };
}
