/** Tracks can be added after playback starts, including on the first selection of a server subtitle. */
export function observeVideoCues(video: HTMLVideoElement, signal: AbortSignal, render: (cues: VTTCue[], showing: boolean) => void) {
  const list = video.textTracks;
  const update = () => {
    const cues: VTTCue[] = [];
    let showing = false;
    for (const track of Array.from(list)) {
      if (track.mode !== 'showing' || track.kind !== 'captions' && track.kind !== 'subtitles') continue;
      showing = true;
      for (const cue of Array.from(track.activeCues ?? [])) {
        if (cue instanceof VTTCue) cues.push(cue);
      }
    }
    render(cues, showing);
  };
  const added = (event: TrackEvent) => {
    event.track?.addEventListener('cuechange', update, { signal });
    update();
  };
  list.addEventListener('addtrack', added, { signal });
  list.addEventListener('removetrack', event => {
    event.track?.removeEventListener('cuechange', update);
    update();
  }, { signal });
  list.addEventListener('change', update, { signal });
  for (const track of Array.from(list)) track.addEventListener('cuechange', update, { signal });
  update();
  return update;
}

/** Repeated delay changes are relative to the source timeline, even for newly loaded cues. */
export function createCueDelay() {
  const original = new WeakMap<TextTrackCue, [number, number]>();
  return (track: TextTrack, seconds: number) => {
    for (const cue of Array.from(track.cues ?? [])) {
      let base = original.get(cue);
      if (!base) { base = [cue.startTime, cue.endTime]; original.set(cue, base); }
      const start = base[0] + seconds, end = base[1] + seconds;
      if (cue.endTime !== end) cue.endTime = end;
      if (cue.startTime !== start) cue.startTime = start;
    }
  };
}

/** Hidden TextTracks continue to load cues. The browser has already applied the
 * per-track time shift, so expose the original time base to the compositor. */
export function createTimedCueReader() {
  let previous: import('./file-player').TimedCaption[] = [];
  let previousDelay = 0;
  let prefix = new Float64Array(), last: TextTrackCueList | null | undefined;
  return (track: TextTrack | undefined, now: number, ahead: number, delay: number) => {
    const list = track?.cues;
    if (!list?.length) return [];
    if (last !== list || prefix.length !== list.length || previousDelay !== delay) {
      last = list;
      prefix = new Float64Array(list.length);
      for (let i = 0; i < list.length; i++) prefix[i] = Math.max(list[i]!.endTime * 1000, prefix[i - 1] ?? -Infinity);
    }
    const cues: VTTCue[] = [];
    let low = 0, high = list.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (list[mid]!.startTime * 1000 <= now) low = mid + 1;
      else high = mid;
    }
    for (let i = low - 1; i >= 0 && prefix[i]! > now - 350; i--) {
      const cue = list[i]!;
      if (cue instanceof VTTCue && cue.endTime * 1000 > now - 350) cues.push(cue);
    }
    cues.reverse();
    for (let i = low; i < list.length && cues.length < 128; i++) {
      const cue = list[i]!;
      if (cue.startTime * 1000 > now + ahead) break;
      if (cue instanceof VTTCue && !cues.includes(cue)) cues.push(cue);
    }
    if (previousDelay !== delay || cues.length !== previous.length || cues.some((cue, i) => {
      const old = previous[i]!;
      return old.cue !== cue || old.text !== cue.text || old.start !== cue.startTime * 1000 - delay || old.end !== cue.endTime * 1000 - delay;
    })) {
      previousDelay = delay;
      previous = cues.map(cue => ({ cue, start: cue.startTime * 1000 - delay, end: cue.endTime * 1000 - delay,
        text: cue.text, webvtt: true }));
    }
    return previous;
  };
}
