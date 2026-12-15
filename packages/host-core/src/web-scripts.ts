import type { ScopedStorage, WebEngineProfile, WebEngineUserscript, WebEngineUserscriptRegistration } from '@mediamanager/plugin-sdk';
import { allowsConnection, describeScript, matchesPage, scriptUrl, validateBody, type ScriptDefinition } from './userscript-metadata.ts';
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
type Channel = { close(): void; changed(id: string, key: string, value: string | null): void };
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
    id: script.id, name: script.name, version: script.version, values: saved.values, runAt: script.runAt,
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
  const queue: { frame: object; received(): void }[] = [];
  function reset() {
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
  return { close, changed(id, key, value) { if (documentId) void deliver({ id, change: { key, value } }); } };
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
  async function replace(items: Installed[], hosts = exceptions) {
    assemble('_check', items.filter(item => item.script.enabled), hosts);
    await save(items, hosts);
    for (const channel of channels.values()) channel.close();
    installed = items;
    exceptions = hosts;
    approvals.clear();
  }

  async function handle(item: Installed, command: Command, page: URL, signal: AbortSignal, send: (frame: object) => Promise<void>) {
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
        for (const channel of channels.values()) channel.changed(script.id, key, value);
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

  async function review(code: string, previous: Installed | undefined, sourceUrl: string | undefined, signal: AbortSignal) {
    const next = describeScript(previous?.script.id ?? uuid(), code, true);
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
      if (previous ? previous !== find(previous.script.id) : sourceUrl && installed.some(item => item.saved.sourceUrl === sourceUrl)) {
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
    activeScriptCount(url: string) {
      const page = new URL(url);
      if (exceptions.includes(page.hostname)) return 0;
      return installed.filter(({ script }) => script.enabled && script.include.some(rule => matchesPage(rule, page)) &&
        !script.exclude.some(rule => matchesPage(rule, page))).length;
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
        return await review(code, previous, url.href, signal) ? 'installed' : 'cancelled';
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
      return { initialization, start() {
        services.signal.throwIfAborted();
        if (items.some(item => item.script.grants.some(g => /(?:[Vv]alue|[Rr]equest)/.test(g)))) {
          channels.set(tabId, startChannel(tabId, key, items, services, handle, () => { channels.delete(tabId); }));
        }
      } };
    },
    close(tabId: string) { channels.get(tabId)?.close(); },
    shutdown() {
      for (const channel of channels.values()) channel.close();
      approvals.clear();
    },
  };
}

export type ScriptProfile = Awaited<ReturnType<typeof createScriptProfile>>;
