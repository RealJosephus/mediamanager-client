import { signalArguments, sourceMembers } from './source-members.ts';

// One endpoint per provider heap. No transport-specific globals are installed here.
/**
 * @param {import('@mediamanager/plugin-sdk').SourcePluginConnectContext['sha256']} [sha256]
 * @param {import('@mediamanager/plugin-sdk').SourcePluginConnectContext['extractMedia']} [extractMedia]
 */
export function sourceEndpoint(provider, storage, takeOriginalBody, encode, sha256, extractMedia) {
  let session, challenge, flow;
  const activation = new AbortController();
  const controllers = new Map(), downloads = new Map();
  function describe(next) {
    const values = {}, methods = [];
    for (const [key, kind] of Object.entries(sourceMembers)) {
      if (kind === 'value') { if (next[key] !== undefined) values[key] = next[key]; }
      else if (typeof next[key] === 'function') methods.push(key);
    }
    session = next;
    return { values, methods, disposable: typeof next.dispose === 'function' };
  }
  async function exportDownload(response, operation) {
    const meta = { status: response.status, statusText: response.statusText, url: response.url,
      redirected: response.redirected, headers: Array.from(response.headers.entries()) };
    const native = takeOriginalBody(response);
    if (native) {
      downloads.set(operation, { finish: native.finish });
      return { ...meta, native: native.id };
    }
    if (response.body === null) return { ...meta, empty: true };
    let body = response.body;
    if (!body) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      body = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
    }
    downloads.set(operation, { reader: body.getReader() });
    return meta;
  }
  async function execute(method, args) {
    switch (method) {
      case 'connect': case 'restore': case 'pair': case 'beginFlow': {
        const [values, info] = args;
        const context = { ...info, storage, sha256, extractMedia, fetch: globalThis.fetch, signal: activation.signal };
        if (method === 'connect') return describe(await provider.connectSource(values, context));
        if (method === 'restore' && provider.restoreSource) return describe(await provider.restoreSource(context));
        if (method === 'beginFlow' && provider.beginConnectionFlow) {
          flow = await provider.beginConnectionFlow(context);
          if (typeof flow.submit !== 'function') throw new Error('response');
          return { page: flow.page, disposable: typeof flow.dispose === 'function', canPoll: typeof flow.poll === 'function' };
        }
        if (method !== 'pair' || !provider.beginDeviceSignIn) throw new Error('unsupported');
        challenge = await provider.beginDeviceSignIn(values, context);
        if (typeof challenge.poll !== 'function') throw new Error('response');
        const { code, verificationUrl, qrUrl, expiresAtMs, pollIntervalMs } = challenge;
        return { code, verificationUrl, qrUrl, expiresAtMs, pollIntervalMs, disposable: typeof challenge.dispose === 'function' };
      }
      case 'poll': case 'invoke': case 'submitFlow': case 'pollFlow': {
        const [operation, name, packed] = args;
        const controller = operation ? new AbortController() : undefined;
        if (controller) controllers.set(operation, controller);
        let keep = false;
        try {
          if (method === 'submitFlow') return await flow.submit(packed, controller.signal);
          if (method === 'pollFlow') return await flow.poll(controller.signal);
          if (method === 'poll') {
            const next = await challenge.poll(controller.signal);
            if (!next) return;
            challenge = undefined;
            return describe(next);
          }
          if (!Object.prototype.hasOwnProperty.call(sourceMembers, name) || sourceMembers[name] !== 'method' || typeof session[name] !== 'function') throw new Error('unsupported');
          const values = packed.map(box => box[0]);
          const signalIndex = signalArguments[name];
          if (controller && signalIndex !== undefined) values[signalIndex] = controller.signal;
          if ((name === 'performAdminAction' || name === 'performAccountAction') && controller) values[3] = { id: values[3], signal: controller.signal };
          if (name === 'openDownload') values[2].signal = controller.signal;
          const result = await session[name](...values);
          if (name !== 'openDownload') return result;
          const metadata = await exportDownload(result, operation);
          keep = true;
          return metadata;
        } finally { if (!keep) controllers.delete(operation); }
      }
      case 'dispose':
        await (session ?? challenge ?? flow)?.dispose?.();
        return;
      case 'abortActivation':
        activation.abort();
        return;
      case 'abortOperation':
        controllers.get(args[0])?.abort();
        return;
      case 'readDownload': {
        const download = downloads.get(args[0]);
        if (!download) throw new Error('closed');
        let bytes = download.remainder;
        if (!bytes) {
          const { done, value } = await download.reader.read();
          if (done) return null;
          bytes = value;
        }
        download.remainder = bytes.byteLength > 65536 ? bytes.subarray(65536) : undefined;
        return encode(bytes.subarray(0, 65536));
      }
      case 'finishDownload': {
        const [operation, cancel] = args;
        if (cancel) controllers.get(operation)?.abort();
        controllers.delete(operation);
        const download = downloads.get(operation);
        downloads.delete(operation);
        download?.finish?.();
        if (download?.reader) {
          try { if (cancel) await download.reader.cancel(); }
          finally { download.reader.releaseLock(); }
        }
        return;
      }
      default: throw new Error('unsupported');
    }
  }
  return execute;
}
