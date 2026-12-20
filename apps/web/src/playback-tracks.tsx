import { delayLimitMs, useTrackDelay } from '@mediamanager/app-state/track-delay';
import type { TrackLabel } from '@mediamanager/app-state/video';
import { mediaLanguageName, mediaLanguageTitle, mediaTrackLabel, orderMediaTracks } from '@mediamanager/i18n';
import { deviceTrackPreferences, useMessages } from '@mediamanager/i18n/react';
import { audioTrackLabel, type FilePlayback } from './file-player';
import { PlayerIcon } from './icon';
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

type TrackChoice = ChoiceOption<number> & Pick<TrackLabel, 'shared' | 'note'> & { language?: string | null; title?: string | null };

/** Automatic and Off are commands, not tracks. Keep them out of the threshold and format comparison. */
export function trackMenuOptions(choices: readonly TrackChoice[], tracks: readonly TrackChoice[]) {
  if (tracks.length < 10) return { choices };
  const common = tracks[0]?.shared;
  const panelHint = common && tracks.every(row => row.shared === common) ? common : undefined;
  return {
    panelHint,
    choices: panelHint ? choices.map(row => row.shared ? { ...row, subtitle: row.note } : row) : choices,
    searchKeywords: (row: TrackChoice) =>
      [row.language, row.title, row.shared, mediaLanguageName(row.language, 'en')].filter(Boolean).join(' '),
  };
}

export function PlaybackTrackMenu({ kind, tracks, value, disabled, off = -1, onChange }: {
  kind: 'audio' | 'subtitle'; tracks: readonly TrackChoice[]; value?: number; disabled?: boolean;
  off?: number; onChange(value: number): void;
}) {
  const t = useMessages(), audio = kind === 'audio';
  const choices = orderMediaTracks(tracks, kind, deviceTrackPreferences());
  return <ChoiceMenu<number> className="track-menu" label={t(audio ? 'player:audioTrack' : 'player:subtitleTrack')}
    inlineLabel={t(audio ? 'player:audioTrack' : 'player:subtitles')} hideLabel triggerIcon={audio ? 'volume' : 'subtitles'}
    value={value} disabled={disabled} onChange={onChange}
    {...trackMenuOptions(audio ? choices : [{ value: off, label: t('common:off') }, ...choices], tracks)} />;
}

function StaticTrack({ icon, label, value }: { icon: 'volume' | 'subtitles'; label?: string; value: string }) {
  return <div className="static-track">
    <PlayerIcon name={icon} size={18} />{label && <span>{label}</span>}
    <bdi dir="auto">{value}</bdi>
  </div>;
}

export function SingleAudioTrack({ track }: { track: { title?: string | null; language?: string | null } }) {
  const t = useMessages();
  const language = !track.title?.trim() && mediaLanguageName(track.language);
  return <StaticTrack icon="volume" label={t('player:audioTrack')} value={language || mediaTrackLabel(track, 1)} />;
}

export function AudioTracks({ audio, single, labels, select, delay, onDelay, more, disabled }: {
  audio?: FilePlayback['audio'];
  single?: { title?: string; language?: string };
  labels?: ReadonlyMap<number, TrackLabel>;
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

export function SubtitleTracks({ captions, labels, select, delay, onDelay, temporary }: {
  labels?: ReadonlyMap<number, TrackLabel>;
  temporary?: boolean;
  captions: NonNullable<FilePlayback['captions']>;
  select: SelectTrack;
  delay: number;
  onDelay(value: number): void;
}) {
  const t = useMessages();
  if (!captions.tracks.length) return <div className="track-group">
    <StaticTrack icon="subtitles" value={t('player:subtitleUnavailable')} />
  </div>;
  return <fieldset className="audio-options track-group" aria-label={t('player:subtitles')}>
    <PlaybackTrackMenu kind="subtitle" value={captions.selected()}
      tracks={captions.tracks.map(track => {
        const row = labels?.get(track.id), language = row?.language ?? track.language;
        const label = row?.label ?? mediaLanguageTitle(language, track.label) ?? track.label;
        return { ...row, value: track.id, language, title: row?.title ?? track.label,
          label: temporary && track.id === captions.selected() ? t('player:rewoundSubtitle', { track: label }) : label };
      })}
      onChange={next => select(() => captions.select(next))} />
    <TrackDelayField subtitle value={delay} changed={onDelay} write={ms => captions.delay(ms)} />
  </fieldset>;
}
