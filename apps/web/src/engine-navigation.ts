type MediaClock = Pick<HTMLMediaElement, 'currentTime' | 'buffered' | 'seeking' | 'readyState' | 'error' | 'ended'>;

export function bufferedAhead({ buffered, currentTime }: MediaClock) {
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime <= buffered.end(i)) return buffered.end(i) - currentTime;
  }
}

// libmedia ignores seeks during SEEKING. Its audio and video selectors also use
// the seek pipeline, even when the HTML video element has already fired "seeked".
export function engineNavigation(signal: AbortSignal, seekPlayer: (timestamp: bigint) => Promise<void>) {
  let tail = Promise.resolve();
  let waiting: { timestamp: bigint; result: Promise<void> } | undefined;
  let video: MediaClock | undefined;
  let check: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener('abort', () => clearTimeout(check), { once: true });

  function enqueue(run: () => Promise<void>, recover = true) {
    clearTimeout(check);
    const result = tail.then(() => {
      signal.throwIfAborted();
      return run();
    });
    tail = result.then(() => {
      if (!recover || signal.aborted || tail !== last || !video?.seeking) return;
      const target = video.currentTime;
      // After an MSE refill Chromium can stay at HAVE_METADATA indefinitely
      // despite buffering past the target. Rebuild the decoder queue once.
      // Setting currentTime on the element alone leaves that queue stuck.
      check = setTimeout(() => {
        if (signal.aborted || tail !== last || !video?.seeking || video.currentTime !== target ||
            video.error || video.ended || video.readyState >= 2 || (bufferedAhead(video) ?? 0) < .25) return;
        void enqueue(() => seekPlayer(BigInt(Math.round(target * 1000))), false);
      }, 750);
    }, () => {});
    const last = tail;
    return result;
  }

  function seekMilliseconds(timestamp: bigint) {
    if (waiting) {
      waiting.timestamp = timestamp;
      return waiting.result;
    }
    const request: { timestamp: bigint; result: Promise<void> } = { timestamp, result: enqueue(() => {
      if (waiting === request) waiting = undefined;
      return seekPlayer(request.timestamp);
    }) };
    waiting = request;
    return request.result;
  }

  return {
    watchMediaSource(element: MediaClock) { video = element; },
    seekMilliseconds,
    seek: (seconds: number) => seekMilliseconds(BigInt(Math.round(seconds * 1000))),
    change(run: () => Promise<void>) {
      // Only collapse consecutive scrubs on the same side of a track or rendition change.
      waiting = undefined;
      return enqueue(run);
    },
  };
}
