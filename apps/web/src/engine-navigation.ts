// libmedia ignores seeks during SEEKING. Its video selector also uses the seek
// pipeline, even when the HTML video element has already fired "seeked".
export function engineNavigation(signal: AbortSignal, seekPlayer: (timestamp: bigint) => Promise<void>) {
  let tail = Promise.resolve();
  let waiting: { timestamp: bigint; result: Promise<void> } | undefined;

  function enqueue(run: () => Promise<void>) {
    const result = tail.then(() => {
      signal.throwIfAborted();
      return run();
    });
    tail = result.catch(() => {});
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
    seekMilliseconds,
    seek: (seconds: number) => seekMilliseconds(BigInt(Math.round(seconds * 1000))),
    change(run: () => Promise<void>) {
      // Only collapse consecutive scrubs on the same side of a rendition change.
      waiting = undefined;
      return enqueue(run);
    },
  };
}
