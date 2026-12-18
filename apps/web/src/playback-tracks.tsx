import { delayLimitMs, useTrackDelay } from '@mediamanager/app-state/track-delay';
import { mediaLanguageName, mediaLanguageTitle, mediaTrackLabel, orderMediaTracks } from '@mediamanager/i18n';
import { deviceTrackPreferences, useMessages } from '@mediamanager/i18n/react';
import { audioTrackLabel, type FilePlayback } from './file-player';
import { Icon } from './icon';
import { ChoiceMenu, PlaybackDelay, type ChoiceOption } from './selection-controls';

export function TrackDelayField({ subtitle, value, write, changed }: {
  subtitle?: boolean; value: number; write(ms: number): void | Promise<void>; changed?(value: number): void;
}) {
  const t = useMessages(), input = useTrackDelay(value, write, changed);
  return <PlaybackDelay label={t(subtitle ? 'player:subtitleDelay' : 'player:audioDelay')} saving={input.saving}
    increment={50} step={1} min={-delayLimitMs} max={delayLimitMs} value={input.text}
    decrease={{ label: t('player:delayDown', { value: 50 }), press: input.value === -delayLimitMs ? undefined : () => input.step(-50) }}
    increase={{ label: t('player:delayUp', { value: 50 }), press: input.value === delayLimitMs ? undefined : () => input.step(50) }}
    reset={() => input.submit(0)} cancel={input.value === undefined ? input.cancel : undefined}
    aria-invalid={input.error === 'player:delayRange'} error={input.error && t(input.error)}
    onChange={event => input.edit(event.currentTarget.value, true)}
    onBlur={() => { if (input.value === undefined) input.cancel(); }}
    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); input.submit(); } }} />;
}

type SelectTrack = (change: () => Promise<void>) => void;

type TrackChoice = ChoiceOption<number> & { language?: string | null; title?: string | null };

export function PlaybackTrackMenu({ kind, tracks, value, disabled, off = -1, onChange }: {
  kind: 'audio' | 'subtitle'; tracks: readonly TrackChoice[]; value?: number; disabled?: boolean;
  off?: number; onChange(value: number): void;
}) {
  const t = useMessages(), audio = kind === 'audio';
  const choices = orderMediaTracks(tracks, kind, deviceTrackPreferences());
  return <ChoiceMenu<number> label={t(audio ? 'player:audioTrack' : 'player:subtitleTrack')}
    inlineLabel={t(audio ? 'player:audioTrack' : 'player:subtitles')} hideLabel triggerIcon={audio ? 'volume' : 'subtitles'}
    value={value} disabled={disabled} onChange={onChange}
    choices={audio ? choices : [{ value: off, label: t('common:off') }, ...choices]} />;
}

export function SingleAudioTrack({ track }: { track: { title?: string | null; language?: string | null } }) {
  const t = useMessages();
  const language = !track.title?.trim() && mediaLanguageName(track.language);
  return <div className="single-audio-track">
    <Icon name="volume" size={18} /><span>{t('player:audioTrack')}</span>
    <bdi dir="auto">{language || mediaTrackLabel(track, 1)}</bdi>
  </div>;
}

export function AudioTracks({ audio, single, labels, select, delay, onDelay, more, disabled }: {
  audio?: FilePlayback['audio'];
  single?: { title?: string; language?: string };
  labels?: ReadonlyMap<number, { label: string; subtitle?: string }>;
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
    {showMenu && <PlaybackTrackMenu kind="audio" value={audio.selected()}
      tracks={audio.tracks.map((track, ordinal) => ({
        value: track.id, language: track.language, title: track.title, ...(labels?.get(track.id) ?? { label: audioTrackLabel(track, ordinal) }),
      }))}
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
    <PlaybackTrackMenu kind="subtitle" value={captions.selected()}
      tracks={captions.tracks.map(track => {
        const title = titles?.get(track.id);
        const supplement = title && !track.label.includes(title);
        const name = supplement ? title : track.label;
        const label = mediaLanguageTitle(track.language, name) || name;
        return { value: track.id, language: track.language, title: name, subtitle: supplement && track.label !== label ? track.label : undefined,
          label: temporary && track.id === captions.selected() ? t('player:rewoundSubtitle', { track: label }) : label };
      })}
      onChange={next => select(() => captions.select(next))} />
    <TrackDelayField subtitle value={delay} changed={onDelay} write={ms => captions.delay(ms)} />
  </fieldset>;
}
