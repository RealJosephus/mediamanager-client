import { delayLimitMs, useTrackDelay } from '@mediamanager/app-state/track-delay';
import { mediaLanguageName, mediaLanguageTitle, mediaTrackLabel } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useId } from 'react';
import { audioTrackLabel, type FilePlayback } from './file-player';
import { Icon } from './icon';
import { ChoiceMenu } from './selection-controls';

export function TrackDelayField({ subtitle, value, write, changed }: {
  subtitle?: boolean; value: number; write(ms: number): void | Promise<void>; changed?(value: number): void;
}) {
  const t = useMessages(), input = useTrackDelay(value, write, changed), id = useId();
  return <div className="track-delay" aria-busy={input.saving}>
    <label htmlFor={id}>{t(subtitle ? 'player:subtitleDelay' : 'player:audioDelay')}</label>
    <div className="delay-stepper">
      <button type="button" className="secondary" aria-label={t('player:delayDown', { value: 50 })}
        disabled={input.value === -delayLimitMs} onClick={() => input.step(-50)}><bdi dir="ltr">−50</bdi></button>
      <input id={id} dir="ltr" type="number" step={1} min={-delayLimitMs} max={delayLimitMs} value={input.text}
        aria-invalid={input.error === 'player:delayRange'} onChange={event => input.edit(event.currentTarget.value, true)}
        onBlur={() => { if (input.value === undefined) input.cancel(); }}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); input.submit(); }
          if (event.key === 'Escape' && input.value === undefined) {
            event.preventDefault(); event.stopPropagation(); input.cancel();
          }
        }} />
      <button type="button" className="secondary" aria-label={t('player:delayUp', { value: 50 })}
        disabled={input.value === delayLimitMs} onClick={() => input.step(50)}><bdi dir="ltr">+50</bdi></button>
      <button type="button" className="secondary" aria-label={t('player:resetDelay')} title={t('player:resetDelay')}
        onClick={() => input.submit(0)}><Icon name="reload" size={17} /></button>
    </div>
    {input.error && <p className="error" role="alert">{t(input.error)}</p>}
  </div>;
}

type SelectTrack = (change: () => Promise<void>) => void;

export function SingleAudioTrack({ track }: { track: { title?: string | null; language?: string | null } }) {
  const t = useMessages();
  const language = !track.title?.trim() && mediaLanguageName(track.language);
  return <div className="single-audio-track">
    <Icon name="volume" size={18} /><span>{t('player:audioTrack')}</span>
    <bdi dir="auto">{language || mediaTrackLabel(track, 1)}</bdi>
  </div>;
}

export function AudioTracks({ audio, single, select, delay, onDelay, more, disabled }: {
  audio?: FilePlayback['audio'];
  single?: { title?: string; language?: string };
  select: SelectTrack;
  delay: number;
  onDelay(value: number): void;
  more?: { loading: boolean; open(): void };
  disabled?: boolean;
}) {
  const t = useMessages();
  const showMenu = audio && audio.tracks.length > 1;
  const fixed = single ?? (audio?.tracks.length === 1 && (audio.delay || more) ? audio.tracks[0] : undefined);
  if (!showMenu && !fixed && !audio?.delay && !more) return null;
  return <fieldset className="audio-options track-group" disabled={disabled} aria-label={t('player:audioTracks')}>
    {!showMenu && fixed && <SingleAudioTrack track={fixed} />}
    {showMenu && <ChoiceMenu<number> label={t('player:audioTrack')} inlineLabel={t('player:audioTrack')} hideLabel triggerIcon="volume" value={audio.selected()}
      choices={audio.tracks.map(track => ({ value: track.id, label: audioTrackLabel(track) }))}
      onChange={next => select(() => audio.select(next))} />}
    {more && <button disabled={more.loading} aria-busy={more.loading} onClick={more.open}>{t('player:showAllAudioTracks')}</button>}
    {audio?.delay && <TrackDelayField value={delay} changed={onDelay} write={ms => audio.delay!(ms)} />}
  </fieldset>;
}

export function SubtitleTracks({ captions, titles, select, delay, onDelay, temporary }: {
  titles?: ReadonlyMap<number, string>;
  temporary?: boolean;
  captions: NonNullable<FilePlayback['captions']>;
  select: SelectTrack;
  delay: number;
  onDelay(value: number): void;
}) {
  const t = useMessages();
  return <fieldset className="audio-options track-group" aria-label={t('player:subtitles')}>
    <ChoiceMenu<number> label={t('player:subtitleTrack')} inlineLabel={t('player:subtitles')} hideLabel triggerIcon="subtitles" value={captions.selected()}
      choices={[{ value: -1, label: t('common:off') }, ...captions.tracks.map(track => {
        const title = titles?.get(track.id);
        const supplement = title && !track.label.includes(title);
        const name = supplement ? title : track.label;
        const label = track.language && mediaLanguageTitle(track.language, name) || name;
        return { value: track.id, subtitle: supplement && track.label !== label ? track.label : undefined,
          label: temporary && track.id === captions.selected() ? t('player:rewoundSubtitle', { track: label }) : label };
      })]}
      onChange={next => select(() => captions.select(next))} />
    <TrackDelayField subtitle value={delay} changed={onDelay} write={ms => captions.delay(ms)} />
  </fieldset>;
}
