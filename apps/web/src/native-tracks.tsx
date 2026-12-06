import { mediaTrackLabel } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import { ChoiceMenu } from './selection-controls';

type TrackKind = 'audio' | 'subtitle';
interface Track {
  kind: TrackKind; id: number; title: string | null; language: string | null; selected: boolean;
}
interface TrackList { revision: number; tracks: Track[] }

export function NativeTrackMenus({ revision }: { revision: number }) {
  const t = useMessages();
  const [tracks, setTracks] = useState<Track[]>([]), [error, setError] = useState('');
  const [busy, setBusy] = useState(false), [attempt, setAttempt] = useState(0);
  const active = useRef(false);
  useEffect(() => {
    let current = true;
    active.current = true;
    setError('');
    void invoke<TrackList>('playback_tracks').then(list => {
      if (current && list.revision === revision) setTracks(list.tracks);
    }).catch(reason => { if (current) setError(String(reason)); });
    return () => { current = false; active.current = false; };
  }, [revision, attempt]);

  async function select(kind: TrackKind, id: number) {
    setBusy(true);
    setError('');
    try {
      await invoke('select_playback_track', { revision, kind, id });
      const list = await invoke<TrackList>('playback_tracks');
      if (active.current && list.revision === revision) setTracks(list.tracks);
    } catch (reason) { if (active.current) setError(String(reason)); }
    finally { if (active.current) setBusy(false); }
  }
  const audio = tracks.filter(track => track.kind === 'audio'), subtitles = tracks.filter(track => track.kind === 'subtitle');
  if (audio.length < 2 && !subtitles.length && !error) return null;
  const choice = (track: Track) => ({ value: track.id, label: mediaTrackLabel(track, track.id) });
  return <details className="native-tracks">
    <summary>{t('player:audioAndSubtitles')}</summary>
    <fieldset aria-busy={busy} aria-label={t('player:audioAndSubtitles')}>
      {audio.length > 1 && <ChoiceMenu label={t('player:audioTrack')} choices={audio.map(choice)} disabled={busy}
        value={audio.find(track => track.selected)?.id} onChange={id => void select('audio', id)} />}
      {subtitles.length > 0 && <ChoiceMenu label={t('player:subtitleTrack')} disabled={busy}
        choices={[{ value: 0, label: t('common:off') }, ...subtitles.map(choice)]}
        value={subtitles.find(track => track.selected)?.id ?? 0} onChange={id => void select('subtitle', id)} />}
      {error && <div><p role="alert">{error}</p><button type="button" className="secondary"
        onClick={() => setAttempt(n => n + 1)}>{t('common:retry')}</button></div>}
    </fieldset>
  </details>;
}
