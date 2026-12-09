import { useMessages } from '@mediamanager/i18n/react';
import { audioTrackLabel, type FilePlayback } from './file-player';
import { ChoiceMenu } from './selection-controls';

type SelectTrack = (change: () => Promise<void>) => void;

export function AudioTracks({ audio, select, delay, onDelay, more, disabled }: {
  audio?: FilePlayback['audio'];
  select: SelectTrack;
  delay: number;
  onDelay(value: number): void;
  more?: { loading: boolean; open(): void };
  disabled?: boolean;
}) {
  const t = useMessages();
  const showMenu = audio && (audio.tracks.length > 1 || Boolean(audio.delay));
  if (!showMenu && !more) return null;
  return <fieldset className="audio-options" disabled={disabled}><legend>{t('player:audioTracks')}</legend>
    {showMenu && <ChoiceMenu<number> label={t('player:audioTrack')} hideLabel value={audio.selected()}
      choices={audio.tracks.map(track => ({ value: track.id, label: audioTrackLabel(track) }))}
      onChange={next => select(() => audio.select(next))} />}
    {more && <button disabled={more.loading} aria-busy={more.loading} onClick={more.open}>{t('player:showAllAudioTracks')}</button>}
    {audio?.delay && <label>{t('player:audioDelay')}<input type="number" step="1" value={delay} onChange={event => {
      const value = event.currentTarget.valueAsNumber;
      if (Number.isFinite(value)) {
        onDelay(value);
        select(async () => { await audio.delay?.(value); });
      }
    }} /></label>}
  </fieldset>;
}

export function SubtitleTracks({ captions, select, delay, onDelay, onError }: {
  captions: NonNullable<FilePlayback['captions']>;
  select: SelectTrack;
  delay: number;
  onDelay(value: number): void;
  onError(reason: unknown): void;
}) {
  const t = useMessages();
  return <fieldset className="audio-options"><legend>{t('player:subtitles')}</legend>
    <ChoiceMenu<number> label={t('player:subtitleTrack')} hideLabel value={captions.selected()}
      choices={[{ value: -1, label: t('common:off') }, ...captions.tracks.map(track => ({ value: track.id, label: track.label }))]}
      onChange={next => select(() => captions.select(next))} />
    <label>{t('player:subtitleDelay')}<input type="number" step="1" value={delay} onChange={event => {
      const value = event.currentTarget.valueAsNumber;
      if (!Number.isFinite(value)) return;
      onDelay(value);
      void Promise.resolve(captions.delay(value)).catch(onError);
    }} /></label>
  </fieldset>;
}
