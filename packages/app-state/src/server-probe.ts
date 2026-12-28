import type { SourceFetch, SourcePlugin } from '@mediamanager/plugin-sdk';

type Candidate = { id: string; names: readonly string[]; product?: string; name?: string; setupComplete?: string };
type Transport = (address: string, pluginId: string) => SourceFetch;
type ProbeDescriptor = Pick<SourcePlugin['manifest'], 'id' | 'serverProbe'>;
export type ServerMatch = { id: string; address: string; serverName?: string; setupRequired?: true };

const maxProbeBytes = 65536;

async function publicInfo(transport: SourceFetch, url: URL, signal: AbortSignal) {
  if (signal.aborted) return;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let stop!: () => void;
  const cancelled = new Promise<undefined>(resolve => {
    stop = () => {
      resolve(undefined);
      void reader?.cancel().catch(() => undefined);
    };
  });
  async function load() {
    const response = await transport(url.href, { method: 'GET', signal, credentials: 'omit', redirect: 'error',
      cache: 'no-store', referrerPolicy: 'no-referrer', timeoutMs: 5000 });
    if (signal.aborted || !response.ok || response.redirected || Number(response.headers.get('content-length')) > maxProbeBytes) {
      void response.body?.cancel().catch(() => undefined);
      return;
    }
    if (!response.body) return;
    reader = response.body.getReader();
    const bytes = new Uint8Array(maxProbeBytes);
    let length = 0;
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (length + value.byteLength > maxProbeBytes) {
          void reader.cancel().catch(() => undefined);
          return;
        }
        bytes.set(value, length);
        length += value.byteLength;
      }
    } finally { reader.releaseLock(); }
    if (signal.aborted) return;
    const text = new TextDecoder().decode(bytes.subarray(0, length)).trim();
    // Some endpoints send a bare product name even with an application/json content type.
    try { return JSON.parse(text) as unknown; } catch { return text; }
  }
  // A native transport may ignore the abort signal while opening or while
  // reading a body. Never let a late response select a source for credentials.
  signal.addEventListener('abort', stop, { once: true });
  try { return await Promise.race([cancelled, load()]); }
  finally { signal.removeEventListener('abort', stop); }
}

function own(data: unknown, key: string) {
  return data && typeof data === 'object' && Object.hasOwn(data, key) ? (data as Record<string, unknown>)[key] : undefined;
}

function field(data: unknown, key: string) {
  const value = own(data, key);
  return typeof value === 'string' ? value.trim() : undefined;
}

function displayName(data: unknown, key: string) {
  const name = field(data, key);
  return name && name.length <= 160 && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name) ? name : undefined;
}

export function connectionName(original: string, alias?: string) {
  const serverName = alias?.trim() || original;
  return { serverName, reportedServerName: serverName !== original ? original : undefined };
}

export async function serverDisplayName(address: string, plugin: SourcePlugin, fetchSource?: Transport) {
  const { id, serverProbe } = plugin.manifest;
  if (!serverProbe?.info) return;
  const base = new URL(address.replace(/\/+$/, '') + '/');
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.search || base.hash) return;
  const info = await publicInfo(fetchSource?.(address, id) ?? fetch, new URL(serverProbe.info.path, base), AbortSignal.timeout(2500));
  return displayName(info, serverProbe.info.name);
}

/** Share one anonymous request per path. Never try credentials to disambiguate a server. */
export async function detectServer(address: string, plugins: readonly ProbeDescriptor[], fetchSource?: Transport,
  signal?: AbortSignal): Promise<ServerMatch | undefined> {
  if (signal?.aborted) return;
  const base = new URL(address);
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.search || base.hash) throw Error('address');
  base.pathname = base.pathname.replace(/\/+$/, '') + '/';
  const paths = new Map<string, Candidate[]>();
  function add(path: string, candidate: Candidate) {
    const list = paths.get(path) ?? [];
    list.push(candidate);
    paths.set(path, list);
  }
  for (const { id, serverProbe: probe } of plugins) {
    if (probe?.info) add(probe.info.path, { id, names: probe.names, product: probe.info.product,
      name: probe.info.name, setupComplete: probe.info.setupComplete });
  }
  for (const { id, serverProbe: probe } of plugins) {
    if (probe) add(probe.path, { id, names: probe.names });
  }
  const attempts = [{ address, base, paths }];
  for (const { id, serverProbe: probe } of plugins) {
    if (!probe?.alternatePrefix) continue;
    const suffix = '/' + probe.alternatePrefix + '/';
    if (base.pathname.toLowerCase().endsWith(suffix.toLowerCase())) {
      // A pasted compatibility endpoint may omit product info. Try the same origin's
      // canonical API only after the supplied base, and require a positive match there.
      const parent = new URL(base);
      parent.pathname = base.pathname.slice(0, 1 - suffix.length);
      attempts.push({ address: parent.href, base: parent, paths: new Map(paths) });
    } else {
      add(probe.alternatePrefix + '/' + probe.path, { id, names: probe.names });
    }
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timeout = setTimeout(stop, 5000);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    for (const attempt of attempts) {
      const labels = new Map<string, string>();
      for (const [path, candidates] of attempt.paths) {
        if (controller.signal.aborted) return;
        const url = new URL(path, attempt.base);
        if (url.origin !== base.origin || !url.pathname.startsWith(attempt.base.pathname)) continue;
        const transport = fetchSource?.(attempt.address, candidates[0]!.id) ?? fetch;
        const info = await publicInfo(transport, url, controller.signal).catch(() => undefined);
        if (controller.signal.aborted) return;
        const found = candidates.filter(candidate => {
          const label = candidate.name && displayName(info, candidate.name);
          if (label) labels.set(candidate.id, label);
          const product = candidate.product ? field(info, candidate.product) : info;
          return typeof product === 'string' && candidate.names.some(value => value.toLowerCase() === product.trim().toLowerCase());
        });
        if (found.length > 1) return;
        if (found.length) {
          const { id, setupComplete } = found[0]!, serverName = labels.get(id);
          const needsSetup = setupComplete && own(info, setupComplete) === false;
          return { id, address: attempt.address, ...serverName && { serverName }, ...needsSetup && { setupRequired: true } };
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    clearTimeout(timeout);
  }
}
