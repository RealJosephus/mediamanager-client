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
