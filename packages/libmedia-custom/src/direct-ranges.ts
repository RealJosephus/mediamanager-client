import { awaitMedia, checkMediaStatus, discardMedia, fetchMediaResponse, MediaHttpError, mediaVersion, originalMediaBytes,
  parseContentRange, rangeValidator, readAttachmentResponse, readMediaRange, storageOrigin, withMediaReadDeadline,
  type MediaVersion, type RangeHeaders } from '@mediamanager/host-core/media-range';

class InvalidRange extends Error {}

export interface DirectRangeFallback {
  url: string;
  selected(): void;
}

/** Share the actual representation observed by the main cursors with the
 * preview reader. HEAD may have no validators, or describe a redirect. */
export function directRanges(url: string, size: number, fetcher: typeof fetch, owner: AbortSignal, fallback?: DirectRangeFallback, fields?: RangeHeaders) {
  // Keep the source-issued entry point, never a response's temporary redirect.
  let active = url;
  const origins = new Map<string, { route: string | undefined; redirected: boolean }>();
  let version: MediaVersion | undefined, blocked = false;
  function observe(entry: string, response: Response, knownRange: boolean) {
    const current = mediaVersion(size, response.headers);
    const origin = storageOrigin(entry, response, fields);
    function verify() {
      if (!version) return;
      const changed = version.etag !== current.etag || version.modified !== current.modified;
      const redirected = origins.has(entry) && origins.get(entry)?.route !== origin;
      if (entry !== active || redirected) {
        // Two equally sized, unversioned cuts cannot be joined. This also
        // covers a storage host change behind the same signed entry point.
        if (changed || !knownRange || !rangeValidator(version))
          throw new InvalidRange('Matroska fallback representation changed');
      } else if (changed && (version.etag && version.etag !== current.etag || version.modified && version.modified !== current.modified)) {
        blocked = true;
        throw new InvalidRange('Matroska source changed during playback');
      }
    }
    // Reject bad headers before pulling. A parallel cursor can pin a newer
    // validator during that pull, while a cancelled seek may yield no bytes.
    verify();
    return () => {
      verify();
      if (!knownRange || origin === undefined || response.redirected && !current.etag?.startsWith('"')
        || origins.has(entry) && origins.get(entry)?.route !== origin
        || version && (version.etag !== current.etag || version.modified !== current.modified)) blocked = true;
      origins.set(entry, { route: origin, redirected: response.redirected });
      version = current;
    };
  }
  function request(entry: string, start: number, end: number, signal: AbortSignal, preview = false) {
    signal.throwIfAborted();
    return fetchMediaResponse(fetcher, entry, {
      headers: { Range: 'bytes=' + start + '-' + end }, credentials: 'omit', referrerPolicy: 'no-referrer', signal,
      ...(fallback || preview ? { cache: 'no-store' } : {}),
      ...(preview && { redirect: origins.get(entry)?.redirected ? 'follow' : 'error' }),
    });
  }

  function stream(start: number, end: number) {
    const lifetime = new AbortController();
    const signal = AbortSignal.any([owner, lifetime.signal]);
    let offset = start, retries = 0, responseEnd = end, entry = active;
    let preferFallback = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let rest: Uint8Array | undefined;
    let confirm: (() => void) | undefined;
    function discard() {
      signal.removeEventListener('abort', discard);
      if (reader) {
        void reader.cancel(signal.reason).catch(() => undefined);
        reader.releaseLock();
      }
      reader = undefined;
      rest = undefined;
      confirm = undefined;
    }
    function stop() { lifetime.abort(); discard(); }
    async function open(opening: AbortSignal) {
      entry = preferFallback && fallback ? fallback.url : active;
      const response = await request(entry, offset, end, opening);
      checkMediaStatus(response);
      const switching = entry === fallback?.url || entry !== active;
      const raw = response.headers.get('Content-Range');
      const unknownSize = raw?.endsWith('/*');
      const range = parseContentRange(unknownSize ? raw!.slice(0, -1) + size : raw);
      const whole = offset === 0 && response.status === 200;
      const length = response.headers.get('Content-Length');
      const count = Number(length);
      const expected = whole ? size : range ? range.end + 1 - offset : undefined;
      const invalidLength = length !== null && (!/^\d+$/u.test(length) || !Number.isSafeInteger(count) || count === 0
        || (expected === undefined ? count > end + 1 - offset : count !== expected));
      if (opening.aborted || !response.body || !originalMediaBytes(response.headers, fields) || invalidLength || whole && raw !== null
        || switching && (whole || !range || unknownSize) || !whole && (response.status !== 206 ||
          raw !== null && (!range || range.start !== offset || range.end > end || range.size !== size))) {
        discardMedia(response);
        opening.throwIfAborted();
        throw new InvalidRange('Unexpected Matroska stream range (HTTP ' + response.status + ')');
      }
      responseEnd = whole ? size - 1 : range?.end ?? (length ? offset + count - 1 : end);
      reader = response.body.getReader();
      signal.addEventListener('abort', discard, { once: true });
      confirm = observe(entry, response, !!range && !unknownSize);
    }
    // A user can pause for hours. Limit only the time spent waiting for the
    // next non-empty chunk, including a redirect that never returns headers.
    async function receive() {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(new DOMException('Media read stalled', 'TimeoutError')), 15000);
      try {
        if (!reader) await open(AbortSignal.any([signal, timeout.signal]));
        for (;;) {
          signal.throwIfAborted();
          const next = await awaitMedia(reader!.read(), timeout.signal);
          signal.throwIfAborted();
          if (next.done || next.value.byteLength) return next;
        }
      } finally { clearTimeout(timer); }
    }
    async function read(output: Uint8Array) {
      signal.throwIfAborted();
      while (!rest?.byteLength) {
        try {
          const chunk = await receive();
          signal.throwIfAborted();
          if (chunk.done) {
            if (offset !== responseEnd + 1) throw Error('Incomplete Matroska range');
            // Some origins cap a large window. Resume its contiguous suffix
            // only when the movie actually needs the next byte.
            signal.removeEventListener('abort', discard);
            reader!.releaseLock();
            reader = undefined;
            continue;
          }
          if (chunk.value.byteLength > responseEnd + 1 - offset) throw new InvalidRange('Oversized Matroska range');
          confirm?.();
          confirm = undefined;
          rest = chunk.value.subarray(0, end + 1 - offset);
          // A cancelled seek cannot retire the preferred route for the
          // remaining cursors. Commit after receiving validated media bytes.
          if (rest.length && fallback && entry === fallback.url && active !== entry) {
            active = entry;
            fallback.selected();
          }
        } catch (reason) {
          discard();
          signal.throwIfAborted();
          if (reason instanceof InvalidRange || reason instanceof MediaHttpError) throw reason;
          // A redirect may allow HEAD but block GET, or lose CORS after a
          // signed URL rotates. Resume the missing suffix without a new seek.
          if (fallback && entry !== fallback.url && (!version || rangeValidator(version))) {
            preferFallback = true;
            continue;
          }
          if (++retries > 3) throw reason;
          // Retry only transport interruptions and resume at delivered bytes.
          // An abort during backoff cannot reopen an abandoned cursor.
          await new Promise<void>((resolve, reject) => {
            const abort = () => { clearTimeout(timer); reject(signal.reason); };
            const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 1000);
            signal.addEventListener('abort', abort, { once: true });
          });
        }
      }
      const n = Math.min(output.byteLength, rest.length);
      output.set(rest.subarray(0, n));
      rest = rest.subarray(n);
      offset += n;
      retries = 0;
      return n;
    }
    return { read, stop };
  }

  async function previewRange(start: number, end: number, hover: AbortSignal) {
    const signal = AbortSignal.any([owner, hover]);
    signal.throwIfAborted();
    if (blocked || !version || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
        end < start || end >= size || end - start >= 512 * 1024) throw Error('Unavailable preview range');
    const entry = active;
    const response = await request(entry, start, end, signal, true);
    const current = mediaVersion(size, response.headers);
    if (blocked || !originalMediaBytes(response.headers, fields) || origins.get(entry)?.route !== storageOrigin(entry, response, fields)
      || version.etag !== current.etag || version.modified !== current.modified) {
      blocked = true;
      discardMedia(response);
      throw Error('Changed Matroska preview source');
    }
    const { bytes } = await readMediaRange(response, start, end, { size }, undefined, signal, fields);
    signal.throwIfAborted();
    if (blocked) throw Error('Changed Matroska preview source');
    return { status: response.status, bytes };
  }
  // A font is optional. Verify it against the movie's actual GET, without
  // changing either the playback route or the timeline's origin policy.
  async function attachmentRange(start: number, end: number, cursor: AbortSignal) {
    const ownerSignal = AbortSignal.any([owner, cursor]);
    ownerSignal.throwIfAborted();
    const initial = active, expected = version;
    if (!expected) throw Error('Unavailable Matroska attachment');
    const matches = (current: MediaVersion) => current.etag === expected.etag && current.modified === expected.modified;
    function read(entry: string) {
      return withMediaReadDeadline(ownerSignal, async (signal, progress) => {
        const response = await request(entry, start, end, signal);
        checkMediaStatus(response);
        const origin = storageOrigin(entry, response, fields);
        if (origin === undefined || origins.has(entry) && origins.get(entry)?.route !== origin
          || !matches(mediaVersion(size, response.headers))) {
          discardMedia(response);
          throw new InvalidRange('Matroska attachment source changed');
        }
        // A different route needs visible proof of the complete file length.
        const hidden = entry === initial && !response.headers.has('Content-Range');
        const part = await readAttachmentResponse(response, start, end, signal, progress, { size: hidden ? 0 : size }, fields);
        signal.throwIfAborted();
        if (!version || !matches(version)) throw new InvalidRange('Matroska attachment source changed');
        return part.bytes;
      });
    }
    try { return await read(initial); }
    catch (error) {
      ownerSignal.throwIfAborted();
      if (!fallback || fallback.url === initial || !rangeValidator(expected) || error instanceof MediaHttpError && error.refused) throw error;
      return read(fallback.url);
    }
  }
  return { stream, previewRange, attachmentRange };
}
