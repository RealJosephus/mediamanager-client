import type { ScopedStorage, WebEngineProfile, WebEngineUserscript, WebEngineUserscriptRegistration } from '@mediamanager/plugin-sdk';
import { allowsConnection, describeScript, matchesPage, newerVersion, scriptUrl, validateBody, type ScriptDefinition } from './userscript-metadata.ts';
import { documentRuntime } from './userscript-runtime.mjs';

export interface ScriptPrompt {
  profile: string; name: string;
  install?: { matches: readonly string[]; grants: readonly string[]; connect: readonly string[]; resources: string[];
    code: string; sourceUrl?: string; version?: string; previous?: { name: string; version?: string } };
  connection?: { from: string; to: string; method: string };
}
export interface ScriptRequest {
  url: string; source: string; approvedOrigin: string; connect: readonly string[];
  method: string; headers: [string, string][]; body?: string; timeoutMs: number;
}
export type ScriptResponse = { status: number; statusText: string; headers: [string, string][] } | { data: string };
export interface ScriptServices {
  signal: AbortSignal;
  confirm(prompt: ScriptPrompt, signal: AbortSignal): Promise<boolean>;
  http(request: ScriptRequest, signal: AbortSignal): AsyncIterable<ScriptResponse>;
  exchange(tabId: string, expression: string): Promise<string | undefined>;
}

type Asset = { data: string; type: string };
type Saved = { id: string; sourceUrl?: string; code: string; enabled: boolean; assets: Asset[]; values: Record<string, string> };
type Installed = { script: ScriptDefinition; saved: Saved; body: string };
type Frame = { nonce: string; url: string; message?: string };
type Command = { id: string; request: number; action: string; data: unknown };
type MenuCommand = { token: string; id: string; name: string; label: string; run(): boolean };
type Channel = { close(): void; changed(id: string, key: string, value: string | null): void; commands(url: string): MenuCommand[] };
const uuid = () => crypto.randomUUID().replaceAll('-', '');
const catalogKey = 'userscripts-v1';

function bytes(base64: string) { return Uint8Array.from(atob(base64), c => c.charCodeAt(0)); }
function base64(chunks: string[]) { return btoa(chunks.map(part => atob(part)).join('')); }

async function download(script: ScriptDefinition, services: ScriptServices) {
  const assets: Asset[] = [];
  let length = 0;
  for (const resource of script.resources) {
    const url = scriptUrl(resource.url);
    const data: string[] = [];
    let type = 'application/octet-stream';
    for await (const event of services.http({ url: url.href, source: url.origin, approvedOrigin: url.origin,
      connect: ['self'], method: 'GET', headers: [], timeoutMs: 30000 }, services.signal)) {
      if ('status' in event) {
        if (event.status !== 200) throw Error('Could not load script resource (HTTP ' + event.status + ')');
        const mime = event.headers.find(([name]) => name === 'content-type')?.[1].split(';')[0];
        if (mime && /^[\w.+-]+\/[\w.+-]+$/.test(mime)) type = mime;
      } else {
        length += event.data.length;
        if (length > 8 * 1024 * 1024) throw Error('Script resources too large');
        data.push(event.data);
      }
    }
    assets.push({ type, data: base64(data) });
  }
  return assets;
}

function install(saved: Saved): Installed {
  const { id, code, enabled, assets } = saved;
  const script = describeScript(id, code, enabled);
  if (!Array.isArray(assets) || assets.length !== script.resources.length) throw Error('Incomplete script resources');
  const required = script.resources.flatMap(({ name }, index) => {
    if (name) return [];
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes(assets[index]!.data));
    validateBody(source);
    return [source];
  });
  const params = ['GM', ...script.grants.filter(g => g !== 'none' && !g.startsWith('GM.'))];
  const body = 'function(' + params.join(',') + '){\n' + [...required, code].join('\n;\n') + '\n}';
  validateBody('(' + body + ')');
  return { saved, script, body };
}

function publicInfo({ script, saved }: Installed): WebEngineUserscript {
  const { id, code, name, version, enabled, matches, grants, connectDomains, runAt } = script;
  return { id, code, name, version, enabled, sourceUrl: saved.sourceUrl, matches: [...matches], grants: [...grants], connectDomains: [...connectDomains], runAt };
}

function assemble(key: string, items: Installed[], exceptions: string[]) {
  // Programs are arguments, never nested in the scope of the message queue.
  const definitions = items.map(({ script, saved }) => ({
    id: script.id, name: script.name, namespace: script.namespace, version: script.version, values: saved.values, runAt: script.runAt,
    grants: script.grants, include: script.include, exclude: script.exclude,
    resources: script.resources.flatMap(({ name }, index) => name ? [{ name, ...saved.assets[index] }] : []),
  }));
  const programs = items.map(item => item.body).join(',\n');
  const source = 'const ' + key + ' = (' + documentRuntime.toString() + ')(JSON.parse('
    + JSON.stringify(JSON.stringify(definitions)) + '),[' + programs + '],'
    + JSON.stringify(exceptions) + ',(' + matchesPage.toString() + '));';
  if (new TextEncoder().encode(source).length > 16 * 1024 * 1024) throw Error('Enabled scripts exceed the viewport limit');
  return source;
}

function fetchRequest(script: ScriptDefinition, page: URL, data: unknown): ScriptRequest {
  if (!script.grants.includes('GM_xmlhttpRequest') && !script.grants.includes('GM.xmlHttpRequest')) throw Error('Missing HTTP grant');
  const input = data as Record<string, unknown>;
  if (typeof input?.url !== 'string' || typeof input.method !== 'string' || !Array.isArray(input.headers)
    || input.headers.some(pair => !Array.isArray(pair) || pair.length !== 2 || !pair.every(s => typeof s === 'string'))
    || (input.body != null && typeof input.body !== 'string')) throw Error('Invalid script request');
  const url = scriptUrl(input.url, page);
  if (!allowsConnection(script, page, url)) throw Error('Destination outside @connect');
  const method = input.method.toUpperCase();
  if (!['GET', 'HEAD', 'DELETE', 'PUT', 'POST', 'PATCH'].includes(method)) throw Error('Unsupported request method');
  const timeoutMs = input.timeout || 900000;
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 900000) {
    throw Error('Invalid request timeout');
  }
  return { url: url.href, source: page.origin, approvedOrigin: url.origin, connect: script.connectDomains,
    method, headers: input.headers, body: input.body ?? undefined, timeoutMs };
}

function startChannel(tabId: string, key: string, installed: Installed[], services: ScriptServices,
  handle: (item: Installed, command: Command, page: URL, signal: AbortSignal, send: (frame: object) => Promise<void>) => Promise<void>,
  onClose: () => void): Channel {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false, exchanging = false, documentId = '';
  const running = new Map<number, AbortController>();
  const menus = new Map<string, MenuCommand & { page: string }>();
  const queue: { frame: object; received(): void }[] = [];
  function reset() {
    menus.clear();
    for (const item of running.values()) item.abort();
    running.clear();
    for (const item of queue.splice(0)) item.received();
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    reset();
    services.signal.removeEventListener('abort', close);
    onClose();
  }
  function schedule(delay: number) {
    if (closed || exchanging) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void pump(); }, delay);
  }
  function deliver(frame: object) {
    if (closed) return Promise.resolve();
    const pending = new Promise<void>(received => queue.push({ frame, received }));
    schedule(0);
    return pending;
  }
  function dispatch(message: string, address: string) {
    const command: Command = JSON.parse(message);
    const item = installed.find(entry => entry.script.id === command.id);
    const page = scriptUrl(address);
    if (!item || !Number.isSafeInteger(command.request) || running.has(command.request)
      || !item.script.include.some(rule => matchesPage(rule, page)) || item.script.exclude.some(rule => matchesPage(rule, page))) return;
    if (command.action === 'menu') {
      const { key, label } = command.data as { key: string; label: string | null };
      const method = label === null ? 'unregisterMenuCommand' : 'registerMenuCommand';
      const { grants, id, name } = item.script;
      if ((!grants.includes('GM_' + method) && !grants.includes('GM.' + method)) ||
        typeof key !== 'string' || !key || key.length > 160) return;
      const index = JSON.stringify([id, key]);
      if (label === null) { menus.delete(index); return; }
      if ((!menus.has(index) && menus.size >= 32) || typeof label !== 'string' || !label.trim() || label.length > 160) return;
      const token = uuid(), generation = command.request;
      menus.set(index, { id, name, token, page: page.href, label, run() {
        if (closed || !documentId || menus.get(index)?.token !== token || queue.length >= 256) return false;
        void deliver({ id, menu: key, generation });
        return true;
      } });
      return;
    }
    if (command.action === 'abort') {
      if (typeof command.data === 'number') running.get(command.data)?.abort();
      return;
    }
    const request = command.request;
    if (running.size >= 16) { void deliver({ request, error: 'Too many script operations' }); return; }
    const controller = new AbortController();
    running.set(request, controller);
    const send = (frame: object) => controller.signal.aborted ? Promise.resolve() : deliver({ ...frame, request });
    void handle(item, command, page, controller.signal, send)
      .catch(reason => send({ error: reason instanceof Error ? reason.message : 'Script operation failed' }))
      .finally(() => { if (running.get(request) === controller) running.delete(request); });
  }

  async function pump() {
    if (closed || exchanging) return;
    exchanging = true;
    const batch = queue.splice(0, 1);
    let active = false;
    try {
      const expression = 'typeof ' + key + '==="function"?' + key + '(' + JSON.stringify(documentId) + ','
        + JSON.stringify(batch.map(item => item.frame)) + '):null';
      const text = await services.exchange(tabId, expression);
      if (closed) return;
      const frame: Frame | undefined = text ? JSON.parse(text) : undefined;
      if (documentId !== (frame?.nonce ?? '')) {
        reset();
        documentId = frame?.nonce ?? '';
        active = !!documentId;
      }
      if (frame?.message && documentId) {
        dispatch(frame.message, frame.url);
        active = true;
      }
    } catch {
      reset();
      documentId = '';
    } finally {
      for (const item of batch) item.received();
      exchanging = false;
      schedule(queue.length || active ? 0 : running.size ? 50 : 250);
    }
  }

  services.signal.addEventListener('abort', close, { once: true });
  schedule(0);
  return { close, changed(id, key, value) { if (documentId) void deliver({ id, change: { key, value } }); },
    commands(url) {
      if (!menus.size) return [];
      const address = scriptUrl(url).href;
      return [...menus.values()].filter(menu => menu.page === address);
    } };
}

export async function createScriptProfile(profile: WebEngineProfile, storage: ScopedStorage, services: ScriptServices) {
  const state: { scripts: Saved[]; exceptions: string[] } = JSON.parse(await storage.get(catalogKey) ?? '{"scripts":[],"exceptions":[]}');
  let installed = state.scripts.map(install);
  let exceptions = state.exceptions;
  const channels = new Map<string, Channel>();
  const approvals = new Set<string>();
  let pending = Promise.resolve();
  function serialize(operation: () => Promise<void>) {
    const next = pending.then(operation);
    pending = next.catch(() => {});
    return next;
  }
  const save = async (items: Installed[], hosts: string[]) => {
    services.signal.throwIfAborted();
    const data = JSON.stringify({ scripts: items.map(item => item.saved), exceptions: hosts });
    if (data.length > 24 * 1024 * 1024) throw Error('Script storage limit reached');
    await storage.set(catalogKey, data);
  };
  function find(id: string) {
    const item = installed.find(current => current.script.id === id);
    if (!item) throw Error('Unknown script');
    return item;
  }
  let generation = 0;
  function shutdown() {
    generation++;
    for (const channel of channels.values()) channel.close();
    approvals.clear();
  }
  async function replace(items: Installed[], hosts = exceptions) {
    assemble('_check', items.filter(item => item.script.enabled), hosts);
    await save(items, hosts);
    shutdown();
    installed = items;
    exceptions = hosts;
  }

  async function handle(tabId: string, item: Installed, command: Command, page: URL, signal: AbortSignal, send: (frame: object) => Promise<void>) {
    const { script } = item;
    if (exceptions.includes(page.hostname) || !script.enabled) throw Error('Scripts paused');
    if (command.action === 'write') {
      const { key, value } = command.data as { key: string; value: string | null };
      const method = value === null ? 'deleteValue' : 'setValue';
      if ((!script.grants.includes('GM.' + method) && !script.grants.includes('GM_' + method))
        || typeof key !== 'string' || !key || key.length > 256 || (value !== null && (typeof value !== 'string' || value.length > 65536))) {
        throw Error('Invalid script storage request');
      }
      if (value !== null) JSON.parse(value);
      await serialize(async () => {
        signal.throwIfAborted();
        const previous = item.saved.values;
        const values = { ...previous, [key]: value ?? '' };
        if (value === null) delete values[key];
        if (JSON.stringify(values).length > 512 * 1024) throw Error('Script values too large');
        item.saved.values = values;
        try { await save(installed, exceptions); }
        catch (reason) { item.saved.values = previous; throw reason; }
        for (const [tab, channel] of channels) if (tab !== tabId) channel.changed(script.id, key, value);
      });
      return send({ done: true });
    }
    if (command.action !== 'fetch') throw Error('Unknown script operation');
    const request = fetchRequest(script, page, command.data);
    const key = JSON.stringify([script.id, request.source, request.approvedOrigin]);
    if (request.source !== request.approvedOrigin && !approvals.has(key)) {
      const allowed = await services.confirm({ name: script.name, profile: profile.label,
        connection: { from: request.source, to: request.approvedOrigin, method: request.method } }, signal);
      signal.throwIfAborted();
      if (!allowed) throw Error('Connection denied');
      approvals.add(key);
    }
    signal.throwIfAborted();
    for await (const frame of services.http(request, signal)) {
      signal.throwIfAborted();
      await send('status' in frame ? { ...frame, url: request.url } : frame);
    }
    await send({ done: true });
  }

  function sameIdentity(a: ScriptDefinition, b: ScriptDefinition) {
    return a.name === b.name && a.namespace === b.namespace;
  }
  const duplicate = (next: ScriptDefinition) => installed.some(row => row.saved.sourceUrl && sameIdentity(row.script, next));
  async function review(code: string, previous: Installed | undefined, sourceUrl: string | undefined, signal: AbortSignal,
    next = describeScript(previous?.script.id ?? uuid(), code, true)) {
    const allowed = await services.confirm({ name: next.name, profile: profile.label, install: {
      code, sourceUrl, version: next.version,
      previous: previous && { name: previous.script.name, version: previous.script.version },
      matches: next.matches, grants: next.grants, connect: next.connectDomains, resources: next.resources.map(r => r.url),
    } }, signal);
    signal.throwIfAborted();
    if (!allowed) return;
    const assets = await download(next, { ...services, signal });
    await serialize(async () => {
      signal.throwIfAborted();
      if (previous ? previous !== find(previous.script.id) : sourceUrl && (duplicate(next) || installed.some(item => item.saved.sourceUrl === sourceUrl))) {
        throw Error('Script changed during review');
      }
      const entry = install({ id: next.id, code, sourceUrl, enabled: previous?.script.enabled ?? true,
        assets, values: previous?.saved.values ?? {} });
      await replace(previous ? installed.map(row => row === previous ? entry : row) : [...installed, entry]);
    });
    return publicInfo(find(next.id));
  }

  return {
    list: () => installed.map(publicInfo),
    commands: (tabId: string, url: string) => channels.get(tabId)?.commands(url) ?? [],
    matchingScripts(url: string) {
      const page = new URL(url);
      const matches = installed.filter(({ script }) => script.include.some(rule => matchesPage(rule, page)) &&
        !script.exclude.some(rule => matchesPage(rule, page)));
      return { matchingScriptIds: matches.map(({ script }) => script.id),
        activeScriptCount: exceptions.includes(page.hostname) ? 0 : matches.filter(item => item.script.enabled).length };
    },
    paused: (url: string) => exceptions.includes(new URL(url).hostname),
    pause(host: string, paused: boolean) {
      return serialize(() => replace(installed, paused ? [...new Set([...exceptions, host])] : exceptions.filter(name => name !== host)));
    },
    async register({ code, id }: WebEngineUserscriptRegistration) {
      const result = await review(code, id === undefined ? undefined : find(id), undefined, services.signal);
      if (!result) throw Error('Script installation cancelled');
      return result;
    },
    async importFromUrl(address: string, operation: AbortSignal) {
      const signal = AbortSignal.any([services.signal, operation]);
      signal.throwIfAborted();
      let url: URL;
      try {
        url = scriptUrl(address);
        if (url.protocol !== 'https:' || !/\.user\.js$/i.test(url.pathname) || address.includes('#')) return 'invalid';
      } catch { return 'invalid'; }
      const previous = installed.find(item => item.saved.sourceUrl === url.href);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let length = 0, code = '', ok = false;
      try {
        for await (const event of services.http({ url: url.href, source: url.origin, approvedOrigin: url.origin,
          connect: ['self'], method: 'GET', headers: [], timeoutMs: 30000 }, signal)) {
          signal.throwIfAborted();
          if ('status' in event) {
            if (event.status !== 200 || ok) return 'unavailable';
            ok = true;
          } else {
            if (!ok) return 'unavailable';
            const chunk = bytes(event.data);
            length += chunk.byteLength;
            if (length > 1024 * 1024) return 'tooLarge';
            code += decoder.decode(chunk, { stream: true });
          }
        }
        code += decoder.decode();
      } catch { signal.throwIfAborted(); return 'unavailable'; }
      signal.throwIfAborted();
      if (!ok) return 'unavailable';
      if (previous?.saved.code === code) return 'unchanged';
      try {
        const next = describeScript(previous?.script.id ?? uuid(), code, true);
        if (previous ? !sameIdentity(previous.script, next) : duplicate(next)) return 'conflict';
        if (previous && !newerVersion(previous.script.version, next.version)) return 'unchanged';
        return await review(code, previous, url.href, signal, next) ? 'installed' : 'cancelled';
      } catch (reason) {
        signal.throwIfAborted();
        if (reason instanceof Error && reason.message.startsWith('Unsupported script grant ')) return 'unsupportedGrant';
        return 'failed';
      }
    },
    enable(id: string, enabled: boolean) {
      return serialize(async () => {
        const current = find(id);
        const item = install({ ...current.saved, enabled });
        await replace(installed.map(row => row === current ? item : row));
      });
    },
    remove(id: string) {
      return serialize(async () => {
        const current = find(id);
        await replace(installed.filter(row => row !== current));
      });
    },
    prepare(tabId: string) {
      const items = installed.filter(item => item.script.enabled);
      if (!items.length) return;
      const key = '_mm' + uuid();
      const initialization = assemble(key, items, exceptions);
      const revision = generation;
      let started = false;
      return { initialization, start() {
        services.signal.throwIfAborted();
        if (started || revision !== generation) throw Error('Script configuration changed');
        started = true;
        channels.get(tabId)?.close();
        if (items.some(item => item.script.grants.some(g => /(?:[Vv]alue|[Rr]equest|MenuCommand)/.test(g)))) {
          channels.set(tabId, startChannel(tabId, key, items, services, handle.bind(null, tabId), () => { channels.delete(tabId); }));
        }
      } };
    },
    close(tabId: string) { channels.get(tabId)?.close(); },
    shutdown,
  };
}

export type ScriptProfile = Awaited<ReturnType<typeof createScriptProfile>>;
