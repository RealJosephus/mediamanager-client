// @ts-check
import { localize, localTimestamp } from './localize.mjs';
import labels from './media-browser-labels.mjs';
import accessLabels from './access-labels.mjs';
import { setupServer } from './media-browser-setup.mjs';
import { serverPage } from './connection-copy.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceConnectionPage} Page */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceConnectionFlow} Flow */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePluginConnectContext} Context */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {'jellyfin' | 'mediamanager' | 'emby'} Family */
/** @typedef {{ Id: string, Version: string, ServerName?: string, ProductName?: string, StartupWizardCompleted?: boolean,
 * SetupProgress?: { HasAccount:boolean, HasPassword:boolean } }} Info */

/** @param {string} title @param {string} description @param {string} submitLabel @param {Field[]} [fields] @returns {Page} */
function form(title, description, submitLabel, fields) {
  return { title, description, submitLabel,
    ...(fields?.length && { schema: { version: /** @type {const} */ (1), sections: [{ id: 'connection', title, fields }] } }) };
}

/** @param {string} label @param {string} value @param {{label: string, value: string}[]} options @returns {Field} */
function choice(label, value, options) {
  return { id: 'action', kind: 'select', label, required: true, options, defaultValue: value };
}

/** @param {unknown} reason */
function responseStatus(reason) {
  return /** @type {{status?: number}} */ (reason)?.status;
}

/** @param {Request} send @param {Context} context @param {Family} family
 * @param {{field:Field,choiceHints?:Page['choiceHints'],storage?:import('./media-browser-setup.mjs').StorageSetup,start(direction:string,serverId:string,signal:AbortSignal,serverName?:string):Promise<Page>}} [imports] @returns {Promise<Flow>} */
export async function connectionFlow(send, context, family, imports) {
  const address = context.address;
  if (!address) throw Error('address');
  /** @type {Request} */
  const request = (path, init) => {
    if (init?.signal?.aborted) throw Error('aborted');
    const timeout = AbortSignal.timeout(30000);
    return send(path, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  };
  const tr = localize({ ...labels, ...accessLabels }, context.locale);
  /** @param {AbortSignal | undefined} signal @returns {Promise<Info>} */
  async function identify(signal, progress = false) {
    const current = await (await request('System/Info/Public' + (progress ? '?setup=true' : ''), { signal })).json();
    if (typeof current?.Id !== 'string' || !current.Id || typeof current.Version !== 'string'
      || (current.StartupWizardCompleted != null && typeof current.StartupWizardCompleted !== 'boolean')
      || (family !== 'emby' && typeof current.StartupWizardCompleted !== 'boolean')) throw Error('response');
    const product = current.ProductName;
    if (product && ![family, family + ' server'].includes(String(product).trim().toLowerCase())) throw Error('address');
    return current;
  }
  const info = await identify(context.signal);
  if (imports && info.StartupWizardCompleted === false) {
    const setup = await identify(context.signal, true);
    if (setup.Id !== info.Id || setup.StartupWizardCompleted !== false || setup.Version !== info.Version) throw Error('configuration-changed');
    info.SetupProgress = setup.SetupProgress;
  }
  const target = [info.ServerName, address].filter(Boolean).join('\n');
  /** @param {AbortSignal} signal */
  async function verify(signal) {
    const current = await identify(signal);
    if (current.Id !== info.Id || current.Version !== info.Version
      || current.StartupWizardCompleted !== info.StartupWizardCompleted) throw Error('configuration-changed');
  }
  /** @param {string} route @param {Record<string, string> | undefined} data @param {AbortSignal} signal */
  async function post(route, data, signal) {
    await verify(signal);
    return (await request(route, { method: 'POST', signal, ...(data && (family === 'emby'
      ? { body: new URLSearchParams(data).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' } }
      : { body: JSON.stringify(data) })) })).json();
  }
  /** @type {Flow['submit']} */
  let action = async () => { throw Error('configuration-changed'); };
  /** @param {Page} page @param {string} [name] */
  const describe = (page, name) => serverPage(page, address, name || info.ServerName);
  /** @param {Page} page @param {Flow['submit']} submit @param {string} [name] */
  function step(page, submit, name) { action = submit; return describe(page, name); }
  /** @param {string} message */
  function notice(message) { return describe({ title: tr('Account recovery'), description: message }); }
  /** @param {string} [file] @param {string} [expiration] @param {boolean} [retry] @returns {Page} */
  function enterPin(file, expiration, retry) {
    const expires = expiration && Number.isFinite(Date.parse(expiration)) ? localTimestamp(expiration, context) : undefined;
    const hint = [retry && tr('The code was rejected or expired.'), tr('Enter the recovery code exactly as shown in the server file.'),
      file, expires && tr('Expires {time}', { time: expires }), family === 'emby'
        ? tr('This removes the account password. Set a new password immediately after signing in.')
        : tr('This code becomes the new password. Change it after signing in.')].filter(Boolean).join('\n');
    return step(form(tr('Account recovery'), hint, tr('Reset password'), [
      { id: 'pin', kind: 'secret', label: tr('Recovery code'), required: true },
    ]), async ({ pin }, signal) => {
      if (typeof pin !== 'string' || !pin.trim() || pin.length > 256) throw Error('invalid-setting');
      let result;
      try { result = await post('Users/ForgotPassword/Pin', { Pin: pin }, signal); }
      catch (error) {
        if ([400, 404].includes(responseStatus(error) ?? 0)) return enterPin(file, expiration, true);
        throw error;
      }
      if (result?.Success === false) return enterPin(file, expiration, true);
      if (result?.Success !== true || !Array.isArray(result.UsersReset) || !result.UsersReset.length
        || result.UsersReset.some((/** @type {unknown} */ name) => typeof name !== 'string' || !name.trim())) throw Error('response');
      return describe({ title: tr('Password reset'), description: result.UsersReset.join('\n') + '\n' + (family === 'emby'
        ? tr('Sign in with a blank password and set a new password immediately.')
        : tr('Sign in with the code you entered and change your password.')) });
    });
  }
  function recover() {
    return step(form(tr('Account recovery'), '', tr('Continue'), [
      choice(tr('Recovery method'), 'request', [
        { value: 'request', label: tr('Request a recovery code') }, { value: 'enter', label: tr('I have a recovery code') },
      ]),
      { id: 'username', kind: 'text', label: tr('Username'), required: true, visibleWhen: { fieldId: 'action', equals: 'request' } },
    ]), async ({ action, username }, signal) => {
      if (action === 'enter') return enterPin();
      if (action !== 'request' || typeof username !== 'string' || !username.trim()) throw Error('invalid-setting');
      const result = await post('Users/ForgotPassword', { EnteredUsername: username.trim() }, signal);
      if (result?.Action === 'ContactAdmin') return notice(tr('Contact your server administrator to reset your password.'));
      if (result?.Action === 'InNetworkRequired') return notice(tr('Connect to the local network of the server and try again.'));
      if (result?.Action !== 'PinCode' || typeof result.PinFile !== 'string' || !result.PinFile) throw Error('response');
      if (/^https?:\/\//i.test(result.PinFile)) {
        const url = new URL(result.PinFile);
        if (url.username || url.password || /[\u0000-\u0020\\\u007f]/u.test(result.PinFile)) throw Error('response');
        const prompt = tr('The server provided this recovery page. Verify its address before opening it.');
        return url.protocol === 'https:' ? { ...notice(prompt), externalUrl: url.href } : notice(prompt + '\n' + url.href);
      }
      return enterPin(result.PinFile, result.PinExpirationDate);
    });
  }
  const canChooseSetup = !!imports && info.StartupWizardCompleted === false && !info.SetupProgress?.HasAccount;
  /** @param {AbortSignal | undefined} signal @returns {Promise<Page>} */
  function setup(signal) {
    return setupServer({ request, info, family, tr, target, describe, step, choice, form, verify, identify, storage: imports?.storage,
      chooseSetup: canChooseSetup ? firstRun : undefined }, signal);
  }
  /** @param {() => Page} [resume] @returns {Page} */
  function firstRun(resume) {
    if (!imports) throw Error('configuration-changed');
    return step({ ...form(tr('Set up server'), '', tr('Continue'), [imports.field]),
      choiceButtons: true, choiceHints: imports.choiceHints }, async (values, signal) => {
      const direction = values[imports.field.id];
      await verify(signal);
      if (direction === 'empty') return resume ? resume() : setup(signal);
      if (typeof direction !== 'string' || !imports.field.options?.some(option => option.value === direction))
        throw Error('invalid-setting');
      return imports.start(direction, info.Id, signal, info.ServerName);
    });
  }
  const page = info.StartupWizardCompleted === true ? recover()
    : canChooseSetup ? firstRun()
    : info.StartupWizardCompleted === false ? await setup(context.signal)
    : step(form(tr('Server access'), '', tr('Continue'), [
      choice(tr('Action'), 'recover', [
        { value: 'recover', label: tr('Account recovery') }, { value: 'setup', label: tr('Set up server') },
      ]),
    ]), async ({ action }, signal) => action === 'setup' ? setup(signal) : recover());
  return { page, submit: (values, signal) => action(values, signal) };
}

export { choice, form };
