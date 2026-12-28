import { useState, useSyncExternalStore } from 'react';
import { type SubtitleLayout } from '@mediamanager/app-state/subtitle-layout';
import { delayLimitMs, useTrackDelay } from '@mediamanager/app-state/track-delay';
import type { TrackLabel } from '@mediamanager/app-state/video';
import { trackMenuOptions } from '@mediamanager/app-state/choice-search';
import { mediaLanguageName, mediaLanguageTitle, mediaTrackLabel, orderMediaTracks } from '@mediamanager/i18n';
import { deviceTrackPreferences, useMessages } from '@mediamanager/i18n/react';
import { audioTrackLabel, type FilePlayback } from './file-player';
import { PlayerIcon } from './icon';
import { ChoiceMenu, PlaybackDelay, rangeFillStyle, type ChoiceOption } from './selection-controls';

export function TrackDelayField({ secondary, subtitle, value, write, changed }: {
  secondary?: boolean; subtitle?: boolean; value: number; write(ms: number): void | Promise<void>; changed?(value: number): void;
}) {
  const t = useMessages(), input = useTrackDelay(value, write, changed);
  return <PlaybackDelay label={t(secondary ? 'player:secondarySubtitleDelay' : subtitle ? 'player:subtitleDelay' : 'player:audioDelay')} saving={input.saving}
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

export function PlaybackTrackMenu({ kind, tracks, value, disabled, off = -1, onChange }: {
  kind: 'audio' | 'subtitle' | 'secondary'; tracks: readonly TrackChoice[]; value?: number; disabled?: boolean;
  off?: number; onChange(value: number): void;
}) {
  const t = useMessages(), audio = kind === 'audio';
  const choices = orderMediaTracks(tracks, audio ? 'audio' : 'subtitle', deviceTrackPreferences());
  return <ChoiceMenu<number> className="track-menu" label={t(audio ? 'player:audioTrack' : kind === 'secondary' ? 'player:secondarySubtitleTrack' : 'player:subtitleTrack')}
    inlineLabel={t(audio ? 'player:audioTrack' : kind === 'secondary' ? 'player:secondarySubtitleTrack' : 'player:subtitles')} hideLabel triggerIcon={audio ? 'volume' : 'subtitles'}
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

const emptySubscription = () => () => {};

export function usePictureInPictureAvailable(player?: Pick<FilePlayback, 'captions' | 'pictureInPicture' | 'canPictureInPicture'> | null) {
  return useSyncExternalStore(player?.captions?.observeTracks ?? emptySubscription,
    () => !!player?.pictureInPicture && (player.canPictureInPicture?.() ?? true));
}

export function SubtitleTracks({ captions, labels, select, delay, onDelay, onPairChange, temporary }: {
  labels?: ReadonlyMap<number, TrackLabel>;
  temporary?: boolean;
  onPairChange?(): void;
  captions: NonNullable<FilePlayback['captions']>;
  select: SelectTrack;
  delay: number;
  onDelay(value: number): void;
}) {
  const t = useMessages();
  useSyncExternalStore(captions.observeTracks ?? emptySubscription, () => captions.tracks.length);
  if (!captions.tracks.length && captions.observeTracks) return null;
  if (!captions.tracks.length) return <div className="track-group">
    <StaticTrack icon="subtitles" value={t('player:subtitleUnavailable')} />
  </div>;
  const secondary = captions.secondary, first = captions.selected(), second = secondary?.selected() ?? -1;
  const tracks = captions.tracks.map(track => {
    const row = track.sami ? undefined : labels?.get(track.id), language = row?.language ?? track.language;
    const label = row?.label ?? mediaLanguageTitle(language, track.label) ?? track.label;
    return { ...row, value: track.id, language, title: row?.title ?? track.label,
      label: temporary && track.id === first ? t('player:rewoundSubtitle', { track: label }) : label };
  });
  const primaryDelay = captions.delayMs?.(0) ?? delay, secondaryDelay = captions.delayMs?.(1) ?? 0;
  const swap = async () => {
    if (!captions.swap) throw Error(t('player:subtitleUnavailable'));
    await captions.swap();
    onDelay(secondaryDelay);
  };
  const pair = secondary && tracks.length > 1;
  return <fieldset className="audio-options track-group" aria-label={t('player:subtitles')}>
    <PlaybackTrackMenu kind="subtitle" value={first} tracks={tracks}
      onChange={next => select(next !== -1 && next === second ? swap : () => captions.select(next))} />
    <TrackDelayField key={'main-' + first} subtitle value={primaryDelay} changed={value => { onDelay(value); onPairChange?.(); }} write={ms => captions.delay(ms)} />
    {pair && <PlaybackTrackMenu kind="secondary" value={second} tracks={tracks}
      onChange={next => select(next !== -1 && next === first ? swap : () => secondary!.select(next))} />}
    {pair && second !== -1 && <>
      <TrackDelayField key={'second-' + second} secondary value={secondaryDelay} changed={onPairChange} write={ms => secondary!.delay(ms)} />
      {captions.layout && captions.setLayout && <SubtitleLayoutControls value={captions.layout()}
        swap={() => select(swap)} change={value => select(() => captions.setLayout!(value))} />}
      {captions.collision?.() && <p role="status">{t('player:subtitleCollision')}</p>}
    </>}
  </fieldset>;
}

export function SubtitleLayoutControls({ value, change, swap }: {
  value: SubtitleLayout; change(value: SubtitleLayout): void | Promise<void>; swap(): void | Promise<void>;
}) {
  const t = useMessages();
  const [failed, setFailed] = useState(false);
  function run(action: () => void | Promise<void>) {
    setFailed(false);
    void Promise.resolve().then(action).catch(() => setFailed(true));
  }
  function update(patch: Partial<SubtitleLayout>) { run(() => change({ ...value, ...patch })); }
  return <div className="subtitle-layout track-group">
    <button className="secondary" type="button" onClick={() => run(swap)}>{t('player:swapSubtitles')}</button>
    <ChoiceMenu<SubtitleLayout['mode']> className="track-menu" label={t('player:subtitleLayout')}
      hideLabel inlineLabel={t('player:subtitleLayout')} value={value.mode} onChange={mode => update({ mode })}
      choices={[{ value: 'auto', label: t('player:layoutAuto') }, { value: 'split', label: t('player:layoutSplit') },
        { value: 'original', label: t('player:layoutOriginal') }, { value: 'bar', label: t('player:layoutBar') }]} />
    <ChoiceMenu<SubtitleLayout['lock']> className="track-menu" label={t('player:subtitleLock')}
      hideLabel inlineLabel={t('player:subtitleLock')} value={value.lock} onChange={lock => update({ lock })}
      choices={[{ value: 'none', label: t('player:lockNone') }, { value: 'primary', label: t('player:lockPrimary') },
        { value: 'secondary', label: t('player:lockSecondary') }]} />
    {(['primaryMargin', 'secondaryMargin'] as const).map(key => {
      const label = t(key === 'primaryMargin' ? 'player:primaryMargin' : 'player:secondaryMargin');
      return <label key={key} className="caption-offset"><span>{label}</span>
        <input aria-label={label} type="range" min={-90} max={90} step={1} value={value[key]}
          style={rangeFillStyle(value[key], -90, 90)} onChange={event => update({ [key]: event.currentTarget.valueAsNumber })} />
        <bdi dir="ltr">{value[key]}</bdi>
      </label>;
    })}
    {failed && <p role="alert">{t('library:trackError')}</p>}
  </div>;
}
