import { useCaptionToggle } from './player-panels';
import { delayLimitMs, useTrackDelay } from '@mediamanager/app-state/track-delay';
import { useMessages } from '@mediamanager/i18n/react';
import { audioTrackLabel, type FilePlayback } from './file-player';
import { ChoiceMenu } from './selection-controls';

export function TrackDelayField({ subtitle, value, write, changed }: {
  subtitle?: boolean; value: number; write(ms: number): void | Promise<void>; changed?(value: number): void;
}) {
  const t = useMessages(), input = useTrackDelay(value, write, changed);
  return <div className="track-delay" aria-busy={input.saving}>
    <label>{t(subtitle ? 'player:subtitleDelay' : 'player:audioDelay')}
      <input type="number" step={1} min={-delayLimitMs} max={delayLimitMs} value={input.text}
        aria-invalid={input.error === 'player:delayRange'} onChange={event => input.edit(event.currentTarget.value, true)}
        onBlur={() => { if (input.value === undefined) input.cancel(); }}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); input.submit(); }
          if (event.key === 'Escape' && input.value === undefined) {
            event.preventDefault(); event.stopPropagation(); input.cancel();
          }
        }} />
    </label>
    <div className="track-delay-actions">
      <button type="button" className="secondary" aria-label={t('player:delayDown', { value: 50 })}
        disabled={input.value === -delayLimitMs} onClick={() => input.step(-50)}>{t('player:milliseconds', { value: '−50' })}</button>
      <button type="button" className="secondary" aria-label={t('player:delayUp', { value: 50 })}
        disabled={input.value === delayLimitMs} onClick={() => input.step(50)}>{t('player:milliseconds', { value: '+50' })}</button>
      <button type="button" className="secondary" onClick={() => input.submit(0)}>{t('player:resetDelay')}</button>
    </div>
    {input.error && <p className="error" role="alert">{t(input.error)}</p>}
  </div>;
}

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
    {audio?.delay && <TrackDelayField value={delay} changed={onDelay} write={ms => audio.delay!(ms)} />}
  </fieldset>;
}

export function SubtitleTracks({ captions, select, delay, onDelay, temporary }: {
  temporary?: boolean;
  captions: NonNullable<FilePlayback['captions']>;
  select: SelectTrack;
  delay: number;
  onDelay(value: number): void;
}) {
  const t = useMessages();
  useCaptionToggle(captions.tracks, captions.selected(), -1, id => select(() => captions.select(id)));
  return <fieldset className="audio-options"><legend>{t('player:subtitles')}</legend>
    <ChoiceMenu<number> label={t('player:subtitleTrack')} hideLabel value={captions.selected()}
      choices={[{ value: -1, label: t('common:off') }, ...captions.tracks.map(track => ({ value: track.id,
        label: temporary && track.id === captions.selected() ? t('player:rewoundSubtitle', { track: track.label }) : track.label }))]}
      onChange={next => select(() => captions.select(next))} />
    <TrackDelayField subtitle value={delay} changed={onDelay} write={ms => captions.delay(ms)} />
  </fieldset>;
}
