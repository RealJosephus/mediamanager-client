type ByteStream = ReadableStream<Uint8Array>;
type CopyResponse = (body: ByteStream | null, init: ResponseInit) => Response;

/** Track disturbance even when the caller uses a reader, pipe or tee directly. */
function tracked(source: ByteStream) {
  let used = false;
  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      used = true;
      try {
        const chunk = await reader.read();
        if (chunk.done) { reader.releaseLock(); controller.close(); }
        else controller.enqueue(chunk.value);
      } catch (error) { reader.releaseLock(); throw error; }
    },
    async cancel(reason) {
      used = true;
      try { await reader.cancel(reason); } finally { reader.releaseLock(); }
    },
  }, { highWaterMark: 0 });
  return { body, used: () => used };
}

/** RN's fetch polyfill and the bare Hermes Response both need streaming body methods. */
export function attachResponseBody(response: Response, source: ByteStream | null, copy: CopyResponse = hostCopy): Response {
  let state = source && tracked(source);
  let consuming = false;
  const used = () => consuming || !!state?.used();
  async function bytes() {
    if (!state) return new Uint8Array(0);
    if (used() || state.body.locked) throw new TypeError('Response body already used');
    consuming = true;
    const reader = state.body.getReader(), parts: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        parts.push(chunk.value);
        length += chunk.value.byteLength;
      }
    } finally { reader.releaseLock(); }
    const result = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) { result.set(part, offset); offset += part.byteLength; }
    return result;
  }
  const text = async () => new TextDecoder().decode(await bytes());
  Object.defineProperties(response, {
    body: { get: () => state?.body ?? null }, bodyUsed: { get: used },
    bytes: { value: bytes }, arrayBuffer: { value: async () => (await bytes()).buffer },
    text: { value: text }, json: { value: async () => JSON.parse(await text()) },
    clone: { value() {
      if (used() || state?.body.locked) throw new TypeError('Response body already used');
      const branches = state?.body.tee();
      if (branches) state = tracked(branches[0]);
      const clone = copy(branches?.[1] ?? null, { status: response.status, statusText: response.statusText, headers: response.headers });
      Object.defineProperties(clone, { url: { value: response.url }, redirected: { value: response.redirected } });
      return clone;
    } },
  });
  if (typeof Blob !== 'undefined') Object.defineProperty(response, 'blob', {
    value: async () => new Blob([await bytes()], { type: response.headers.get('content-type') ?? '' }),
  });
  return response;
}

function hostCopy(body: ByteStream | null, init: ResponseInit) {
  return attachResponseBody(new Response(null, init), body);
}
