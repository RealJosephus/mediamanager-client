import { mediaTrackLabel, message as localText } from '@mediamanager/i18n';
import { applyDecoderTracks, useMessages } from '@mediamanager/i18n/react';
import { nativeRenditions, type NativeManifest } from '@mediamanager/app-state/renditions';
import { defaultSubtitleLayout } from '@mediamanager/app-state/subtitle-layout';
import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import type { PlaybackTrack, PlaybackTracks, TrackKind } from '../../tauri/playback/tracks';
import { PlaybackTrackMenu, SingleAudioTrack, SubtitleLayoutControls, TrackDelayField } from './playback-tracks';
import { controlSubtitles } from './native-subtitles';
import { DirectQuality } from './playback-quality';

/** Reuse the open decoder and its track IDs. A clock refresh or an audio-track
 * change must not reset a manually selected video rendition to automatic. */
export function NativeDirectQuality({ revision, manifest, clock, onRead }: {
  revision: number; manifest: NativeManifest;
  onRead(list: PlaybackTracks): void;
  clock: { paused: boolean; ended: boolean; duration: number; time: number };
}) {
  const current = useRef(clock);
  const [controller, setController] = useState<ReturnType<typeof nativeRenditions>>();
  useEffect(() => { current.current = clock; }, [clock]);
  useEffect(() => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    async function read() {
      const list = await invoke<PlaybackTracks>('playback_tracks');
      return !signal.aborted && list.revision === revision ? list.manifest : undefined;
    }
    const adaptive = nativeRenditions(manifest, revision, signal, async (version, id) => {
      await invoke('select_rendition', { revision: version, id });
      const list = await invoke<PlaybackTracks>('playback_tracks');
      if (signal.aborted || list.revision !== revision) return;
      // The new video program can have a different set of muxed audio tracks.
      onRead(list);
      return list.manifest;
    });
    setController(adaptive);
    if (!adaptive) return;
    let timer: ReturnType<typeof setTimeout>;
    async function sample() {
      try {
        if (current.current.paused || current.current.ended || adaptive!.controls.selected() !== 'abr') return;
        const observation = await read(), state = current.current;
        if (!observation || state.paused || state.ended || adaptive!.controls.selected() !== 'abr') return;
        if (!(state.duration > 0) || state.duration - state.time > observation.bufferedSeconds + 0.5) {
          await adaptive!.sample(observation);
        }
      } catch {
        // A missing decoder sample leaves the last confirmed track playing.
      } finally { if (!signal.aborted) timer = setTimeout(sample, 1000); }
    }
    timer = setTimeout(sample, 1000);
    return () => { lifetime.abort(); clearTimeout(timer); };
  }, [revision, onRead]);
  return controller ? <DirectQuality renditions={controller.controls} /> : null;
}

export function NativeTrackMenus({ revision, media, collision, onRead }: {
  revision: number; media?: PlaybackTracks; collision?: boolean; onRead(list: PlaybackTracks): void;
}) {
  const t = useMessages();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false), [attempt, setAttempt] = useState(0);
  const active = useRef(false);
  const initialized = useRef(!!media);
  useEffect(() => {
    let current = true;
    active.current = true;
    setError('');
    void invoke<PlaybackTracks>('playback_tracks').then(async list => {
      if (current && !initialized.current && list.revision === revision) {
        let changed = false;
        await applyDecoderTracks(list.tracks, async (kind, id) => {
          if (!current || (kind === 'subtitle' && list.tracks.some(track => track.selectedSecondary))) return;
          await invoke('select_playback_track', { revision, kind, id });
          changed = true;
        }, 0);
        if (changed && current) list = await invoke<PlaybackTracks>('playback_tracks');
        if (current) initialized.current = true;
      }
      if (current && list.revision === revision) onRead(list);
    }).catch(() => { if (current) setError(localText('player:stateUnavailable')); });
    return () => { current = false; active.current = false; };
  }, [revision, attempt, onRead]);

  async function change(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
      const list = await invoke<PlaybackTracks>('playback_tracks');
      if (active.current && list.revision === revision) onRead(list);
    } catch { if (active.current) setError(localText('library:trackError')); }
    finally { if (active.current) setBusy(false); }
  }
  const select = (kind: TrackKind, id: number) => change(() => invoke('select_playback_track', { revision, kind, id }));
  const tracks = media?.tracks ?? [];
  const delay = (kind: TrackKind, milliseconds: number) => invoke<void>('playback_track_delay', { revision, kind, milliseconds });
  const audio = tracks.filter(track => track.kind === 'audio'), subtitles = tracks.filter(track => track.kind === 'subtitle');
  const primary = subtitles.find(track => track.selected)?.id ?? 0;
  const secondary = subtitles.find(track => track.selectedSecondary)?.id ?? 0;
  if (!audio.length && !subtitles.length && !error) return null;
  const choice = (track: PlaybackTrack) => ({ value: track.id, language: track.language, title: track.title, label: mediaTrackLabel(track, track.id) });
  return <div className="native-tracks">
    <fieldset aria-busy={busy} aria-label={t('player:audioAndSubtitles')}>
      {audio.length > 0 && <div className="track-group">
        {audio.length === 1 && <SingleAudioTrack track={audio[0]!} />}
        {audio.length > 1 && <PlaybackTrackMenu kind="audio" tracks={audio.map(choice)} disabled={busy}
          value={audio.find(track => track.selected)?.id} onChange={id => void select('audio', id)} />}
        <TrackDelayField value={media?.audioDelayMs ?? 0} write={ms => delay('audio', ms)} />
      </div>}
      {subtitles.length > 0 && <div className="track-group">
        <PlaybackTrackMenu kind="subtitle" off={0} disabled={busy} tracks={subtitles.map(choice)}
          value={primary} onChange={id => void select('subtitle', id)} />
        <TrackDelayField key={'main-' + primary} subtitle value={media?.subtitleDelayMs ?? 0} write={ms => delay('subtitle', ms)} />
        {subtitles.length > 1 && <PlaybackTrackMenu kind="secondary" off={0} disabled={busy} tracks={subtitles.map(choice)}
          value={secondary} onChange={id => void change(() => controlSubtitles(revision, { action: 'select', id }))} />}
        {secondary > 0 && <>
          <TrackDelayField key={'second-' + secondary} secondary value={media?.secondarySubtitleDelayMs ?? 0}
            write={async milliseconds => { await controlSubtitles(revision, { action: 'delay', milliseconds }); }} />
          <SubtitleLayoutControls value={media?.subtitleLayout ?? defaultSubtitleLayout}
            change={layout => change(() => controlSubtitles(revision, { action: 'layout', layout }))}
            swap={() => change(() => controlSubtitles(revision, { action: 'swap' }))} />
          {collision && <p role="status">{t('player:subtitleCollision')}</p>}
        </>}
      </div>}
      {error && <div><p role="alert">{error}</p><button type="button" className="secondary"
        onClick={() => setAttempt(n => n + 1)}>{t('common:retry')}</button></div>}
    </fieldset>
  </div>;
}
