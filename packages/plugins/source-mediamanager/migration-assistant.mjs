// @ts-check
import { localize } from '../localize.mjs';
import labels from '../media-browser-labels.mjs';
import access from '../access-labels.mjs';
import messages from './migration-labels.mjs';
import { migrationRoute } from './migration-route.mjs';

/** @typedef {import('../../plugin-sdk/src/index.ts').SourceConnectionPage} Page */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceConnectionFlow} Flow */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourcePluginFieldValues} Values */
/** @typedef {{id:string,name:string}} Account */
/** @typedef {{identityRoot:string, root:string, status:string, rcloneMount?:string,returnAction?:string}} Folder */
/** @typedef {{source:string,output:string,schema:string,serverId:string,metadata?:string,metadataMode:string,
 * databaseBytes?:string,availableBytes:string,embyAccounts:Account[],managerAccounts:Account[],template?:string,
 * storage?:{ready:boolean,folders:Folder[],unsupported:number}}} Review */

/** @param {unknown} value */
function clean(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '\uFFFD');
}
/** @param {string} bytes */
function capacity(bytes) { return (Number(bytes) / 1073741824).toFixed(2) + ' GiB'; }

/** @param {import('../../plugin-sdk/src/index.ts').SourcePluginConnectContext} context @returns {Flow} */
export function migrationAssistant(context) {
  const endpoint = 'http://127.0.0.1:17747';
  const direction = context.guideTopic;
  if (!direction || context.address !== endpoint) throw Error('address');
  const translate = localize({ ...labels, ...access, ...messages }, context.locale);
  /** @param {string} key */
  const tr = key => {
    const text = translate(key);
    return text === key && Object.hasOwn(messages, key) ? messages[key][0] : text;
  };
  const fresh = direction === 'create';
  const labelsForSteps = ['Deployment', 'Pair', 'Folders', 'Review', 'Result'].map(label => tr(label));
  /** @type {Flow['submit']} */
  let submit = async () => { throw Error('configuration-changed'); };
  let secret = '', proof = '';
  /** @param {number} current @param {string} title @param {string[]} lines
   * @param {Field[]} [fields] @param {string} [next] @param {Flow['submit']} [action] @returns {Page} */
  function show(current, title, lines, fields, next, action) {
    if (action) submit = action;
    const description = lines.filter(Boolean).join('\n\n');
    if (description.length > 8150) return { title: tr('Review on the server'), description: tr('Use the manual inventory for this large plan.') };
    return { title: tr(title), description, progress: { labels: labelsForSteps, current },
      ...next && { submitLabel: tr(next) },
      ...fields?.length && { schema: { version: 1, sections: [{ id: 'migrate', title: tr(title), fields }] } } };
  }
  /** @param {string} id @param {string} label @param {string[]} values @returns {Field} */
  function select(id, label, values) {
    return { id, kind: 'select', label: tr(label), defaultValue: values[0], required: true,
      options: values.map(value => ({ value, label: tr(value) })) };
  }
  /** @param {string} id @param {string} label @returns {Field} */
  function toggle(id, label) { return { id, label: tr(label), kind: 'switch', defaultValue: false }; }
  /** @param {object} body @param {AbortSignal} signal */
  async function send(body, signal) {
    const response = await (context.fetch ?? fetch)(endpoint + '/v1/migration', {
      method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (response.status === 403 || response.redirected) throw Error('address');
    const data = await response.json();
    if (!data || !response.ok && !data.problem) throw Error('response');
    return data;
  }
  /** @param {AbortSignal} signal */
  async function status(signal) {
    const info = await send({ action: 'status' }, signal);
    if (!proof || info.proof !== proof) throw Error('address');
    return info;
  }
  /** @param {string} problem */
  function reason(problem) {
    if (problem === 'stopped' || problem === 'confirm') return tr('Stop both services and confirm before continuing.');
    if (problem === 'exists' || problem === 'name' || problem === 'overlap') return tr('Choose an unused folder name outside the source.');
    if (problem === 'template' || problem === 'accounts') return tr('Provide a stopped Emby template with matching accounts.');
    if (problem === 'changed') return tr('The source or plan changed. Review it again.');
    if (problem === 'source') return tr('Choose one source under the workspace or set it on the server.');
    return tr('Check the assistant terminal and the original files before retrying.');
  }
  /** @param {any} data @returns {Page} */
  function outcome(data) {
    if (data.state === 'running') return show(4, 'Migration in progress',
      [tr('Keep the assistant open. Reconnect with the same code to check the result.')], [], 'Check progress',
      async (_, signal) => outcome(await status(signal)));
    if (data.state !== 'done' || !data.receipt) return show(4, 'Review on the server', [reason(data.problem)]);
    const result = data.receipt;
    const okay = result.verified === true && result.ready !== false;
    return show(4, okay ? 'Verification complete' : 'Review on the server', [
      tr('New folder') + '\n' + clean(result.output),
      result.serverId ? 'ID · ' + clean(result.serverId) : '',
      result.report ? tr('Exchange report') + '\n' + clean(result.report) + '\n' +
        tr('Conflicts') + ' · ' + clean(result.conflicts) + '\n' + tr('Issues') + ' · ' + clean(result.issues) : '',
      result.storage ? 'MEDIAMANAGER_STORAGE\n' + clean(result.storage) : '',
      direction?.startsWith('to-') ? (result.arguments ? result.arguments.map(clean).join('\n') : tr('Use the new folder as Emby program data.'))
        : 'MEDIAMANAGER_INSTANCE\n' + clean(result.output) + '\nMEDIAMANAGER_POSTGRES_SCHEMA\n' + clean(result.schema),
      !okay ? tr('Resolve all issues and mount original paths before scanning.') : '',
      tr('Test the new server alone. Check sign-in, playback, images and history before uninstalling. Keep any reused folder.'),
    ]);
  }
  /** @param {ReturnType<typeof migrationRoute>} route @param {string} id @param {Review} plan @param {string} [problem] @returns {Page} */
  function mapFolders(route, id, plan, problem = '') {
    const folders = plan.storage?.folders ?? [];
    if (!route.inbound || !folders.length) return review(route, id, plan);
    if (folders.length > 120 || folders.some(f => clean(f.root) !== f.root || f.identityRoot.length > 220))
      return show(2, 'Review on the server', [tr('Use the manual inventory for this large plan.')]);
    return show(2, 'Media folders', [problem,
      tr('Enter the folders visible to the destination service. Media stays in place. The saved connections will be read-only.'),
      tr('Do not start a scan until all missing mounts are restored.')],
    folders.map((f, index) => ({ id: 'folder' + index, kind: 'text', label: clean(f.identityRoot),
      description: [tr(f.status), f.rcloneMount && 'rclone · ' + clean(f.rcloneMount)].filter(Boolean).join(' · '),
      defaultValue: f.root, required: true })), 'Review', async (values, signal) => {
      const paths = folders.map((_, i) => String(values['folder' + i] ?? ''));
      const data = await send({ action: 'folders', id, paths }, signal);
      if (data.problem === 'changed') return show(2, 'Review on the server', [reason(data.problem)]);
      if (data.problem) return mapFolders(route, id, plan, reason(data.problem));
      if (!data.id || !data.plan || data.plan.direction !== direction) throw Error('response');
      if (!data.plan.storage?.ready && folders.some((f, i) => paths[i] !== f.root))
        return mapFolders(route, data.id, data.plan, tr('Resolve all issues and mount original paths before scanning.'));
      return review(route, data.id, data.plan);
    });
  }
  /** @param {ReturnType<typeof migrationRoute>} route @param {string} id @param {Review} plan @param {string} [problem] @returns {Page} */
  function review(route, id, plan, problem = '') {
    const { embyAccounts: accounts, managerAccounts: users, storage } = plan;
    if (users.length > 110 || accounts.length > 1000)
      return show(3, 'Review on the server', [tr('Use the manual inventory for this large plan.')]);
    /** @type {Field[]} */
    const fields = [];
    /** @param {string} key @param {string} title @returns {Field} */
    const person = (key, title) => ({ kind: 'select', id: key, label: title, required: true,
      options: accounts.map(a => ({ label: clean(a.name) + ' · ' + clean(a.id), value: a.id })) });
    if (direction === 'from-emby' && accounts.length) {
      fields.push(person('owner', tr('Administrator')),
        { id: 'password', label: tr('New password'), kind: 'secret', required: true },
        { id: 'repeat', label: tr('Repeat new password'), kind: 'secret', required: true });
    }
    users.forEach((user, i) => fields.push(person('user' + i, clean(user.name) + ' · ' + clean(user.id) + ' → Emby')));
    const reused = plan.metadataMode === 'reuse';
    if (reused) fields.push(toggle('exclusive', 'I will keep this folder and allow only one server to write to it.'));
    fields.push(toggle('confirm', 'I checked the paths and approve writing to the new destination.'));
    const folders = (storage?.folders ?? []).map(f => clean(f.identityRoot) + ' → ' + clean(f.root) + ' · ' +
      tr(f.status) + (f.rcloneMount ? ' · rclone ' + clean(f.rcloneMount) : '') +
      (f.returnAction === 'restore-original-path' ? '\n' + tr('Restore the original path before scanning') + ' · ' + clean(f.identityRoot) : ''));
    return show(3, 'Review migration', [
      problem, plan.source && tr('Source') + '\n' + clean(plan.source) + '\nID · ' + clean(plan.serverId),
      plan.template ? 'Emby\n' + clean(plan.template) : '',
      tr('New folder') + '\n' + clean(plan.output) + '\nPostgreSQL · ' + clean(plan.schema),
      tr('Available space') + ' · ' + capacity(plan.availableBytes) + (plan.databaseBytes ? '\nSQLite · ' + capacity(plan.databaseBytes) : ''),
      plan.metadata ? tr('Metadata') + '\n' + clean(plan.metadata) + '\n' + tr(reused ? 'Reuse the original metadata folder'
        : plan.metadataMode === 'convert' ? 'Convert references and preserve original files' : 'Independent copy') : '',
      folders.join('\n'), storage && !storage.ready ? tr('Resolve all issues and mount original paths before scanning.') : '',
      route.reviewPaths ? tr('Check paths as the target service account. Remount rclone before scanning.') : '',
      tr('Keep the assistant open. Reconnect with the same code to check the result.'),
    ], fields, fresh ? 'Create server' : 'Start migration', async (values, signal) => {
      if (!values.confirm || reused && !values.exclusive) return review(route, id, plan, reason('confirm'));
      if (values.password !== values.repeat) return review(route, id, plan, tr('Passwords do not match.'));
      const pairs = users.map((user, i) => [user.id, values['user' + i]]);
      if (new Set(pairs.map(pair => pair[1])).size !== pairs.length) return review(route, id, plan, reason('accounts'));
      const started = await send({ action: 'execute', id, confirm: true, stopped: true, exclusive: reused,
        owner: values.owner, password: values.password, repeat: values.repeat, users: Object.fromEntries(pairs) }, signal);
      return outcome(started);
    });
  }
  /** @param {ReturnType<typeof migrationRoute>} route @param {{schema:string,workspace:string}} settings
   * @param {string[]} tips @param {string} [problem] @param {Values} [prior] @returns {Page} */
  function paths(route, settings, tips, problem = '', prior = {}) {
    /** @type {Field[]} */
    const fields = [];
    if (!fresh) fields.push({ id: 'source', label: tr('Source folder in the workspace (optional)'), kind: 'text',
      defaultValue: String(prior.source ?? ''), description: tr('Leave blank to use the installation detected by the assistant.') });
    fields.push({ id: 'name', kind: 'text', label: tr('New folder'), required: true,
      defaultValue: String(prior.name ?? route.targetName + '-new') },
    { id: 'schema', kind: 'text', label: route.inbound || fresh ? tr('New PostgreSQL schema') : tr('Existing PostgreSQL schema'),
      required: true, defaultValue: String(prior.schema ?? settings.schema) });
    if (fresh) fields.push({ id: 'port', kind: 'text', label: 'HTTP', required: true, defaultValue: String(prior.port ?? '8096') });
    if (route.canCompact) fields.push(toggle('compact', 'Reserve the stopped local SQLite database to save space'));
    if (route.canReuse) fields.push(toggle('reuse', 'Reuse the original metadata folder'));
    if (!fresh) fields.push(toggle('stopped', 'Both services are stopped'));
    return show(2, 'Folders', [problem, clean(settings.workspace), ...tips], fields, 'Review', async (values, signal) => {
      if (!fresh && !values.stopped) return paths(route, settings, tips, reason('stopped'), values);
      const data = await send({ ...values, action: 'review', direction }, signal);
      if (data.problem) return paths(route, settings, tips, reason(data.problem), values);
      if (!data.id || !data.plan || data.plan.direction !== direction) throw Error('response');
      return mapFolders(route, data.id, data.plan);
    });
  }
  /** @type {Field[]} */
  const fields = [select('location', 'Access', fresh ? ['local', 'ssh'] : ['local', 'ssh', 'transfer', 'account'])];
  if (!fresh) fields.push(select('source', 'Source', ['host', 'docker']));
  fields.push(select('target', 'Destination', ['host', 'docker']), select('storage', 'Media folders', ['disk', 'mount']));
  const page = show(0, 'Deployment', [tr('Choose where each service runs. No connection is made yet.')], fields, 'Continue',
    async values => {
      const route = migrationRoute(direction, { source: String(values.source ?? 'host'), target: String(values.target),
        storage: String(values.storage), location: String(values.location) });
      const heading = [route.sourceName, route.targetName].filter(Boolean).join(' → ');
      if (route.account) return show(0, 'Administrator', [heading,
        tr('Use the admin dashboard to review users, libraries and available backups. A full conversion needs permission to the stopped files.')]);
      const tips = [heading,
        route.readVolume ? tr('Stop the source container. Use its persistent data volume, including separate configuration mounts.') : '',
        route.writeVolume ? tr('Bind the new folder to the destination container. Keep its old volume disconnected.') : '',
        values.location === 'transfer' ? tr('Stage a stopped copy on the receiving host. A database-only transfer can read PostgreSQL there.') : '',
        route.reviewPaths ? tr('Check paths as the target service account. Remount rclone before scanning.') : ''].filter(Boolean);
      return show(1, 'Pair', [...tips, tr('Start the assistant in MediaManager on the server. Enter its private code.'),
        'npm run instance:assistant', route.remote ? tr('Verify the SSH host key first. Forward only to your own computer.') + '\n' +
        'ssh -a -N -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:17747:127.0.0.1:17747 operator@media-host' : ''],
      [{ id: 'code', kind: 'secret', label: tr('Pairing code'), required: true }], 'Pair', async (input, signal) => {
        const code = String(input.code ?? '').trim();
        if (!/^[\w-]{32}\.[\w-]{22}$/u.test(code)) throw Error('address');
        [secret, proof] = code.split('.');
        const info = await status(signal);
        return info.state === 'idle' ? paths(route, info, tips) : outcome(info);
      });
    });
  return { page, submit: (values, signal) => submit(values, signal), dispose() { secret = ''; proof = ''; } };
}
