let opens = 0;
class Session {
  constructor(context, name) {
    this.context = context;
    this.serverId = 'server';
    this.serverName = name;
    this.userId = name;
    this.address = context.address;
    this.playable = true;
    this.privateValue = 'provider-only';
  }
  async readDanmakuSidecar(path, signal) {
    if (path === 'cancel-download') { this.transfer.abort(); return 'cancelled'; }
    if (path === 'combined-signals') {
      const first = new AbortController(), second = new AbortController();
      const combined = AbortSignal.any([first.signal, second.signal, second.signal]);
      const reason = new Error('second');
      second.abort(reason);
      first.abort();
      if (combined.reason !== reason || AbortSignal.any([second.signal, first.signal]).reason !== reason
        || AbortSignal.any([]).aborted || AbortSignal.abort().reason.name !== 'AbortError') throw Error('Wrong abort reason');
      try { combined.throwIfAborted(); throw Error('Missing abort'); }
      catch (error) { if (error !== reason) throw error; }
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(1)]);
      await new Promise(resolve => timeout.addEventListener('abort', resolve));
      return timeout.reason.name;
    }
    const url = new URL(path, this.address);
    if (path === 'binary') {
      const bytes = Uint8Array.of(7, 0, 255, 128, 42);
      const response = await this.context.fetch(url, { method: 'POST', body: bytes.subarray(1, 4), signal });
      return Array.from(new Uint8Array(await response.arrayBuffer())).join(',');
    }
    return (await fetch(url, { signal: signal ? AbortSignal.any([signal, this.context.signal]) : this.context.signal })).text();
  }
  async openDownload(item, version, { signal }) {
    if (version === 'no-content') return new Response(null, { status: 204 });
    if (version === 'text') return new Response('Hello 🌙');
    if (version === 'copy') {
      const backing = Uint8Array.of(12, 91, 255, 13);
      const response = new Response(backing.subarray(1, 3));
      backing.fill(0);
      const copy = response.clone(), reader = copy.body.getReader();
      await reader.read(); reader.releaseLock();
      if (!copy.bodyUsed || response.bodyUsed) throw new Error('Invalid cloned body state');
      return response;
    }
    if (version === 'self-cancel') {
      this.transfer = new AbortController();
      return fetch(new URL('drip', this.address), { signal: this.transfer.signal });
    }
    const original = await fetch(new URL('binary', this.address), { signal });
    if (version === 'original') return original;
    return new Response(original.body.pipeThrough(new TransformStream({
      transform(value, c) { c.enqueue(value.map(b => b ^ 255)); },
    })), { status: 206, headers: { 'X-Transform': 'invert' } });
  }
  async browseMovies() {
    return { entries: [{ title: await this.context.storage.get('owner'), id: String(opens) }], next: null };
  }
  async signOut() {}
  async dispose() { await this.context.storage.set('disposed', this.userId); }
}
export async function connectSource(values, context) {
  // Inspect the actual Hermes global object. A bare require identifier can be
  // replaced by the module bundler's own CommonJS interop helper.
  for (const name of ['require', 'process', 'nativeModuleProxy', 'XMLHttpRequest', 'window', 'document']) {
    if (typeof globalThis[name] !== 'undefined') throw new Error('Unexpected app global ' + name);
  }
  let canCompile = false;
  try { canCompile = globalThis.Function('return true')(); } catch {}
  if (canCompile) throw new Error('Dynamic compilation enabled');
  opens++;
  if (values.stall) await context.fetch(new URL('stall', context.address), { signal: context.signal });
  await context.storage.set('owner', values.username);
  return new Session(context, values.username);
}
export async function restoreSource(context) {
  opens++;
  return new Session(context, await context.storage.get('owner'));
}
