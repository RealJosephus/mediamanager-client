type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;
type Metadata = { status: number; headers: [string, string][] };

let transport: Invoke | undefined;

// Only a fixed native error denotes invalid metadata or a rejected redirect.
// Other failures may be transient and can contain a signed URL.
export class InvalidLibraryAsset extends Error {
  constructor() { super('Invalid library asset'); }
}

// Only NativePlayer installs the transport. Browser and television readers
// keep their own HTTP implementations and do not import desktop APIs.
export function setLibraryAssetTransport(invoke?: Invoke) { transport = invoke; }

export function routesLibraryAsset(url?: string) {
  return !!transport && !!url && /^https?:\/\//i.test(url);
}

export async function readLibraryAsset(url: string, image: boolean, signal: AbortSignal, range?: string | null) {
  const request = transport;
  if (!request) throw Error('Native library transport unavailable');
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  let active = true;
  let reader: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>> | undefined;
  function finish() {
    active = false;
    signal.removeEventListener('abort', abort);
  }
  function cancel() {
    if (!active) return;
    finish();
    void request!('cancel_library_http', { id }).catch(() => undefined);
  }
  function abort() {
    cancel();
    reader?.error(signal.reason);
  }
  signal.addEventListener('abort', abort, { once: true });
  try {
    const metadata = await request<Metadata>('library_asset_open', { id, url, image, range });
    signal.throwIfAborted();
    if ([204, 205, 304].includes(metadata.status)) {
      cancel();
      return new Response(null, metadata);
    }
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) { reader = controller; },
      async pull(controller) {
        try {
          const chunk = await request<ArrayBuffer>('library_asset_read', { id });
          if (!active) return;
          if (!chunk.byteLength) { finish(); controller.close(); }
          else controller.enqueue(new Uint8Array(chunk));
        } catch {
          if (active) { cancel(); controller.error(Error('Library asset interrupted')); }
        }
      },
      cancel,
    }, { highWaterMark: 0 });
    return new Response(body, metadata);
  } catch (reason) {
    cancel();
    signal.throwIfAborted();
    if (reason === 'Invalid library asset') throw new InvalidLibraryAsset();
    throw Error('Library asset unavailable');
  }
}

export async function readLibraryImage(src: string, signal: AbortSignal) {
  const response = await readLibraryAsset(src, true, signal);
  const limit = 64 * 1024 * 1024;
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('Invalid library image');
  }
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw Error('Library image is too large');
      }
      parts.push(new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer));
    }
  } finally { reader.releaseLock(); }
  const type = response.headers.get('content-type')?.split(';')[0] ?? '';
  // Blob URLs belong to the document origin. Never promote remote HTML or
  // script-bearing documents to an executable type on that origin.
  return new Blob(parts, { type: /^image\/(?:avif|gif|jpe?g|png|webp|bmp|heic|heif|x-icon)$/i.test(type)
    ? type : 'application/octet-stream' });
}
