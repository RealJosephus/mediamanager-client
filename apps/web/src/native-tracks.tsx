import { useCaptionToggle } from './player-panels';
import { mediaTrackLabel } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import type { PlaybackTrack, PlaybackTracks, TrackKind } from '../../tauri/playback/tracks';
import { ChoiceMenu } from './selection-controls';
import { TrackDelayField } from './playback-tracks';

export function NativeTrackMenus({ revision, media, onRead }: {
  revision: number; media?: PlaybackTracks; onRead(list: PlaybackTracks): void;
}) {
  const t = useMessages();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false), [attempt, setAttempt] = useState(0);
  const active = useRef(false);
  useEffect(() => {
    let current = true;
    active.current = true;
    setError('');
    void invoke<PlaybackTracks>('playback_tracks').then(list => {
      if (current && list.revision === revision) onRead(list);
    }).catch(reason => { if (current) setError(String(reason)); });
    return () => { current = false; active.current = false; };
  }, [revision, attempt, onRead]);

  async function select(kind: TrackKind, id: number) {
    setBusy(true);
    setError('');
    try {
      await invoke('select_playback_track', { revision, kind, id });
      const list = await invoke<PlaybackTracks>('playback_tracks');
      if (active.current && list.revision === revision) onRead(list);
    } catch (reason) { if (active.current) setError(String(reason)); }
    finally { if (active.current) setBusy(false); }
  }
  const tracks = media?.tracks ?? [];
  const delay = (kind: TrackKind, milliseconds: number) => invoke<void>('playback_track_delay', { revision, kind, milliseconds });
  const audio = tracks.filter(track => track.kind === 'audio'), subtitles = tracks.filter(track => track.kind === 'subtitle');
  useCaptionToggle(busy ? [] : subtitles, subtitles.find(track => track.selected)?.id, 0, id => void select('subtitle', id));
  if (!audio.length && !subtitles.length && !error) return null;
  const choice = (track: PlaybackTrack) => ({ value: track.id, label: mediaTrackLabel(track, track.id) });
  return <div className="native-tracks">
    <fieldset aria-busy={busy} aria-label={t('player:audioAndSubtitles')}>
      {audio.length > 1 && <ChoiceMenu label={t('player:audioTrack')} choices={audio.map(choice)} disabled={busy}
        value={audio.find(track => track.selected)?.id} onChange={id => void select('audio', id)} />}
      {subtitles.length > 0 && <ChoiceMenu label={t('player:subtitleTrack')} disabled={busy}
        choices={[{ value: 0, label: t('common:off') }, ...subtitles.map(choice)]}
        value={subtitles.find(track => track.selected)?.id ?? 0} onChange={id => void select('subtitle', id)} />}
      {audio.length > 0 && <TrackDelayField value={media?.audioDelayMs ?? 0} write={ms => delay('audio', ms)} />}
      {subtitles.length > 0 && <TrackDelayField subtitle value={media?.subtitleDelayMs ?? 0} write={ms => delay('subtitle', ms)} />}
      {error && <div><p role="alert">{error}</p><button type="button" className="secondary"
        onClick={() => setAttempt(n => n + 1)}>{t('common:retry')}</button></div>}
    </fieldset>
  </div>;
}
