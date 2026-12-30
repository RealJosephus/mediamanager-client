import { NetworkImage } from './network-image';
import { accountChoices } from '@mediamanager/app-state/accounts';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { playbackFailure, recordingVideo } from '@mediamanager/app-state/video';
import { adjacentProgram, channelLabel, groupGuidePrograms, guideSections, offsetChanges, programFilters, programTags, programTime, suggestedInfo, recordingDays, recordingInfo, useGuideGrid, useLiveGuide, type LiveGuide, type LiveTvLibrary, type Placement } from '@mediamanager/app-state/live-tv';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceMediaCard, SourceChannelEntry, SourceEpgProgram, SourceGuideSettings, SourceRecordingEntry } from '@mediamanager/plugin-sdk';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Icon } from './icon';
import { focusAndReveal } from './gamepad-navigation';
import { EmptyState, InlineError, RetryNotice } from './empty-state';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import type { ConnectionSlot, LibraryMovie, openLibrarySource } from './library-source';
import { Confirmation, DiscardChanges, Modal } from './modal';
import { IconButton, LibraryHeading } from './library-heading';
import { ChannelTags } from './live-channel-tags';
import { bindRailDrag, CatalogTabs } from './catalog-rail';
import { ChoiceMenu, MultiChoiceMenu, NumberStepper, SettingSwitch } from './selection-controls';
import './library-live-tv.css';

type Props = { source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string;
  recordingRevisions: ReadonlyMap<string, number>; foreground: boolean;
  guideSettings(slotId: string): SourceGuideSettings | undefined;
  target?: SourceMediaCard; playback?: LibraryPlaybackBackend; locale: string; hourCycle?: 'auto' | 'h23' | 'h12'; close(): void };

export default function LibraryLiveTv(props: Props) {
  const [chosen, choose] = useState(props.currentSlot);
  const slot = props.target ? props.slots.find(row => row.slotId === props.currentSlot)
    : props.slots.find(row => row.slotId === chosen) ?? props.slots[0];
  useLayoutEffect(() => { if (!slot) props.close(); }, [slot, props.close]);
  if (!slot) return null;
  return <Guide key={JSON.stringify([slot.slotId, props.target?.kind, props.target?.id])} {...props} slot={slot} choose={choose} />;
}

function RecordedVideo({ source, playback, slotId, item, guide, close }: Pick<Props, 'source' | 'playback' | 'close'> & {
  slotId: string; item: SourceRecordingEntry; guide: LiveGuide;
}) {
  const t = useMessages();
  const release = useRef<(() => Promise<boolean>) | null>(null);
  const [detail, setDetail] = useState<LibraryMovie>();
  const [error, setError] = useState<ReturnType<typeof playbackFailure>>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const owner = new AbortController();
    void recordingVideo(slotId, item.id, (id, slot) => source.call('details', id, undefined, slot, false, undefined, owner.signal))
      .then(video => { if (!owner.signal.aborted) setDetail(video); },
        reason => { if (!owner.signal.aborted) setError(playbackFailure(reason)); });
    return () => owner.abort();
  }, [source, slotId, item.id, attempt]);
  if (!detail) return <>
    <LibraryHeading title={item.title} action={{ label: t('library:guideBack'), run: close }} />
    {error ? <RetryNotice message={typeof error === 'object' ? t('diagnostics:mediaHttp', error) : t(error)}
      retry={() => { setError(undefined); retry(value => value + 1); }} /> : <p role="status">{t('library:loading')}</p>}
  </>;
  return <>
    <LibraryMoviePlayer movie={detail} source={source} release={release} disabled={false} autoplay fromGuide playback={playback} onStopped={close} />
    <p className="live-summary">{recordingInfo(guide, { ...item, inProgress: !!detail.growingRecording }, t)}</p>
  </>;
}

function Guide({ source, target, slots, slot, playback, locale, hourCycle = 'auto', guideSettings, choose, close,
  recordingRevisions, foreground }: Props & { slot: ConnectionSlot; choose(id: string): void }) {
  const t = useMessages();
  const api = useMemo<LiveTvLibrary>(() => ({
    liveChannels: (...args) => source.call('liveChannels', ...args),
    liveChannelTags: (...args) => source.call('liveChannelTags', ...args),
    setChannelFavorite: (...args) => source.call('setChannelFavorite', ...args),
    livePrograms: (...args) => source.call('livePrograms', ...args),
    liveProgram: (...args) => source.call('liveProgram', ...args),
    liveGuideRange: (...args) => source.call('liveGuideRange', ...args),
    suggestedPrograms: (...args) => source.call('suggestedPrograms', ...args),
    recordings: (...args) => source.call('recordings', ...args),
    recordingTimers: (...args) => source.call('recordingTimers', ...args),
    activeRecordingTimer: (...args) => source.call('activeRecordingTimer', ...args),
    recordingForProgram: (...args) => source.call('recordingForProgram', ...args),
    programTimer: (...args) => source.call('programTimer', ...args),
    recordingDefaults: (...args) => source.call('recordingDefaults', ...args),
    scheduleRecording: (...args) => source.call('scheduleRecording', ...args),
    editRecordingTimer: (...args) => source.call('editRecordingTimer', ...args),
    cancelRecordingTimer: (...args) => source.call('cancelRecordingTimer', ...args),
  }), [source]);
  const grid = useRef<HTMLDivElement>(null);
  const canWatch = slot.capabilities.includes('playback');
  const [watching, watch] = useState<SourceChannelEntry | undefined>(() => canWatch && target?.kind === 'channel' ?
    { id: target.id, name: target.title } : undefined);
  const [recording, play] = useState<SourceRecordingEntry | undefined>(() => canWatch && target?.kind === 'recording' && target.playable ?
    { ...target, inProgress: target.recordingInProgress ?? true, canPlay: target.playable } : undefined);
  const guide = useLiveGuide(api, slot.slotId, locale, hourCycle, guideSettings(slot.slotId), target,
    recordingRevisions.get(slot.slotId), foreground && !recording && !watching);
  const release = useRef<(() => Promise<boolean>) | null>(null);
  const canRecord = slot.capabilities.includes('manageRecordings');
  const { program, timer, channel, setup, settings } = guide;
  const detail = program ?? timer;
  const back = () => {
    if (target && target.kind !== 'program' && (recording || watching)) { close(); return; }
    if (recording) { play(undefined); guide.refresh(); }
    else if (watching) watch(undefined);
    else if (!guide.back()) close();
  };
  useBackAction('page', () => { if (!guide.saving) back(); }, 1 + Number(!!setup || guide.timerFromProgram)
    + Number(!target && !!(program || timer || channel)) + Number(guide.timersOpen || guide.isRecordings || guide.isSuggestions));
  const title = detail?.title ?? target?.title ?? (channel ? channelLabel(channel) : t('library:liveTv'));
  const movie = recording ? { ...recording, type: 'recording' as const, slotId: slot.slotId,
    versionId: recording.id, versionIdIsPlaceholder: true, versions: [], chapters: [] } : watching ?
    { type: 'channel' as const, id: watching.id, title: channelLabel(watching), slotId: slot.slotId } : undefined;
  const onAir = watching && guide.airing(watching.id);
  const airing = onAir?.find(row => row.id === program?.id) ?? onAir?.[0];
  const selectedChannel = program && guide.channels.find(row => row.id === program.channelId);
  const { copy, retry: retryCopy } = guide.airingCopy ?? {};
  const watchCopy = canWatch && (copy ?
    <button className="secondary" data-live-item="play-recording" disabled={guide.saving} onClick={() => play(copy)}>
      <span><Icon name="play" size={16} />{t('library:playRecording')}</span>
    </button> : retryCopy && <>
      <span role="alert">{t('library:requestError')}</span>
      <button className="secondary" onClick={retryCopy}>{t('common:retry')}</button>
    </>);
  const station = selectedChannel ? channelLabel(selectedChannel) : timer?.channelName;
  const screen = movie ? 'player' : setup || guide.timerFromProgram ? 'setup' : detail ? 'detail' : channel ? 'schedule' : guide.section;
  const root = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const entries = useRef(new Map<string, { key: string; top?: number; left?: number }>());
  const [retrying, setRetrying] = useState<{ screen: string; empty: boolean }>();
  const retry = () => {
    setRetrying({ screen, empty: !guide.channels.length });
    guide.retry();
  };
  useLayoutEffect(() => {
    if (!retrying || guide.loading && screen === retrying.screen) return;
    setRetrying(undefined);
    if (screen !== retrying.screen || !root.current || document.activeElement !== document.body) return;
    const target = root.current.querySelector<HTMLButtonElement>('[role=alert] button:enabled, button[data-live-item]:enabled')
      ?? root.current.querySelector<HTMLButtonElement>('.catalog-tabs [aria-current=page], .navigate');
    if (target) focusAndReveal(target);
  }, [retrying, guide.loading, screen]);
  // A programme can open a player, and a channel can open a programme. Restore one level at a time.
  useLayoutEffect(() => {
    const saved = entries.current.get(screen);
    if (!saved) {
      if (screen !== 'player' && !retrying && document.activeElement === document.body) heading.current?.focus();
      return;
    }
    if (guide.loading) return;
    const frame = requestAnimationFrame(() => {
      entries.current.delete(screen);
      const active = document.activeElement;
      if (!root.current || active !== document.body && active !== heading.current && !active?.matches('.live-guide .navigate')) return;
      const target = root.current.querySelector<HTMLButtonElement>('button[data-live-item="' + CSS.escape(saved.key) + '"]:enabled')
        ?? root.current.querySelector<HTMLButtonElement>('button[aria-current=page]')
        ?? root.current.querySelector<HTMLButtonElement>('.navigate');
      if (grid.current) grid.current.scrollTo({ left: saved.left, top: saved.top });
      target?.focus({ preventScroll: true });
      if (target) revealItem(target, grid.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [screen, guide.loading, retrying]);
  return <section ref={root} className="server-library library-page live-guide" aria-label={t('library:liveTv')}
    onClickCapture={event => {
      const key = (event.target as Element).closest<HTMLButtonElement>('button[data-live-item]')?.dataset.liveItem;
      if (key) entries.current.set(screen, { key, top: grid.current?.scrollTop, left: grid.current?.scrollLeft });
    }}>
    {recording?.hasVideoDetails ? <RecordedVideo key={recording.id} source={source} playback={playback}
      item={recording} slotId={slot.slotId} guide={guide} close={back} /> : movie ? <>
      <LibraryMoviePlayer key={movie.id} movie={movie} source={source} release={release} disabled={false} playback={playback} onStopped={back} />
      {recording && !target && <p className="live-summary">{recordingInfo(guide, recording, t)}</p>}
      {airing ? <LiveSummary guide={guide} title={airing.title} program={airing} />
        : watching?.currentProgramTitle && <LiveSummary guide={guide} title={watching.currentProgramTitle} />}
    </> : <>
      <div className="library-navigation">
        <LibraryHeading heading={heading} title={title} action={{ label: t('library:guideBack'), disabled: guide.saving, run: back }}>
          {!detail && !target && <>
            {!channel && slots.length > 1 && <ChoiceMenu hideLabel label={t('library:activeSource')}
              value={slot.slotId} choices={accountChoices(slots, locale)} onChange={choose} />}
            {guide.tagFilter && <ChannelTags filter={guide.tagFilter} />}
            {!channel && guide.toggleFavorites && !guide.isSuggestions && !guide.isRecordings && !guide.timersOpen &&
              <IconButton icon={guide.favorites ? 'heart-filled' : 'heart'} role="switch" aria-checked={guide.favorites}
                label={t('library:favoriteChannelsOnly')} caption={t('library:favoriteChannelsOnly')}
                aria-disabled={guide.saving} onClick={guide.toggleFavorites} />}
            {channel && guide.toggleChannelFavorite && <IconButton icon={channel.favorite ? 'heart-filled' : 'heart'}
              aria-pressed={channel.favorite} label={t(channel.favorite ? 'library:unfavorite' : 'library:favorite')}
              aria-disabled={guide.saving} onClick={() => void guide.toggleChannelFavorite?.()} />}
            <IconButton icon="reload" label={t('library:guideRefresh')} aria-disabled={guide.loading || guide.saving} onClick={guide.refresh} />
          </>}
        </LibraryHeading>
        {!detail && !target && !channel && <CatalogTabs label={t('library:liveTv')} selected={guide.section}>
          {guide.sections.map(name => <button key={name} aria-current={guide.section === name ? 'page' : undefined}
            onClick={() => guide.setSection(name)}>{t(guideSections[name])}</button>)}
        </CatalogTabs>}
      </div>
      {!detail && guide.error && <RetryNotice message={t(guide.error)} pending={guide.loading} retry={retry}
        emptyIcon={(retrying?.empty ?? !guide.channels.length) ? 'tv' : undefined} />}
      {!detail && guide.loading && !guide.error && <p role="status">{t('library:loading')}</p>}
      {guide.notice && <p role="status">{t(guide.notice)}</p>}
      {!detail && channel && guide.favoriteError && <p role="alert">{t(guide.favoriteError)}</p>}
      {detail ? <div className="live-detail">
        <LiveSummary guide={guide} title={station} program={program} timer={timer} />
        {!setup && program?.overview && <p dir="auto">{program.overview}</p>}
        {!setup && program && <div className="dialog-actions live-actions">
          {canRecord && guide.programTimers.map(item => <button key={item.label} className="secondary"
            data-live-item={item.series ? 'series-rule' : 'recording-timer'} disabled={guide.saving}
            onClick={() => void item.open()}>{t(item.label)}</button>)}
          {canWatch && selectedChannel && Date.parse(program.startIso) <= Date.now() && Date.parse(program.endIso) > Date.now() &&
            <button className="primary" data-live-item="watch" disabled={guide.saving} onClick={() => watch(selectedChannel)}><span><Icon name="play" size={16} />{t('library:watchChannel')}</span></button>}
          {watchCopy}
          {!program.timerId && !program.recording && canRecord && Date.parse(program.endIso) > Date.now() && <>
            <RecordingAction guide={guide} action="program" label={t('library:recordProgram')} />
            {guide.customize && <button className="secondary" data-live-item="customize-program" disabled={guide.saving}
              onClick={() => void guide.customize?.(false)}>{t('library:customizeTimer')}</button>}
          </>}
        </div>}
        <fieldset className="live-recording" disabled={guide.saving}>
          {canRecord && !setup && program?.isSeries && !program.seriesTimerId && Date.parse(program.endIso) > Date.now() && <>
            <Airtime guide={guide} start={program.startIso} />
            <RecordingAction guide={guide} action="series" label={t('library:recordSeries')} />
            {guide.customize && <button className="secondary" data-live-item="customize-series"
              onClick={() => void guide.customize?.(true)}>{t('library:customizeSeries')}</button>}
          </>}
          {setup && <>
            <h3>{t(setup.request.series ? 'library:customizeSeries' : 'library:customizeTimer')}</h3>
            {setup.error ? <RetryNotice message={t(setup.error)} retry={() => void guide.retrySetup()} />
              : !settings && <p role="status">{t('library:loading')}</p>}
          </>}
          {canRecord && settings && <>
            {settings.series && <SeriesRules guide={guide} />}
            {guide.fields.map(field => <TimerField key={field.label} field={field} />)}
            <div className="dialog-actions live-save">
              {timer ? <>
                {timer.canEdit !== false && <RecordingAction guide={guide} action="save" label={t('library:saveTimer')} />}
                <RecordingAction guide={guide} action="cancel" label={t(timer.series ? 'library:cancelSeriesTimer' : 'library:cancelTimer')} />
              </> : <RecordingAction guide={guide} action={settings.series ? 'series' : 'program'}
                label={t(settings.series ? 'library:recordSeries' : 'library:recordProgram')} />}
            </div>
            {guide.timerPrompt === 'discard' && <DiscardChanges onCancel={guide.dismissPrompt} discard={guide.discard} />}
            {timer && guide.timerPrompt === 'cancel' && <Confirmation title={t(timer.series ? 'library:cancelSeriesTimer' : 'library:cancelTimer')}
              onCancel={guide.dismissPrompt} cancelLabel={t('library:keepTimer')}
              action={{ label: t('library:confirmCancelTimer'), danger: true, run: guide.cancel }}>
              <strong dir="auto">{timer.title}</strong>
              <p>{t(timer.series ? 'library:cancelSeriesNotice' : 'library:cancelOneNotice')}</p>
            </Confirmation>}
          </>}
        </fieldset>
      </div> : target ? null : guide.isSuggestions ? <>
        <div className="live-filters">
          {programFilters(guide, t).map(filter => <ChoiceMenu key={filter.label} label={filter.label} value={filter.value}
            choices={filter.choices} onChange={filter.choose} />)}
        </div>
        {!guide.loading && !guide.error && (!guide.suggestions.length
          ? <EmptyState icon="tv" title={t('library:noSuggestedPrograms')} /> : <ul className="live-list">
          {guide.suggestions.map(row => <li key={row.id}><button data-live-item={row.id} onClick={() => guide.chooseProgram(row)}>
            <Icon name="tv" size={18} /><strong dir="auto">{row.title}</strong><span>{suggestedInfo(guide, row, t)}</span>
          </button></li>)}
        </ul>)}
        <div className="library-nav">
          {guide.hasPrevious && <button className="secondary" disabled={guide.loading} onClick={guide.previousPage}>{t('library:previousPage')}</button>}
          {guide.next !== null && <button className="secondary" disabled={guide.loading} onClick={guide.nextPage}>{t('library:nextPage')}</button>}
        </div>
      </> : guide.isRecordings ? <>
        {!guide.loading && !guide.error && (!guide.recordings.length
          ? <EmptyState icon="film" title={t('library:noRecordings')} /> : <ul className="live-list">
          {guide.recordings.map(row => <li className="live-capture" key={row.id}>
            <button data-live-item={row.id} disabled={!canWatch || !row.canPlay} onClick={() => play(row)}>
              <Icon name="play" size={18} /><strong dir="auto">{row.title}</strong>
              <span>{recordingInfo(guide, row, t)}</span>
            </button>
            {canRecord && row.inProgress && row.timerId && <button className="live-capture-options" data-live-item={'timer:' + row.id}
              onClick={() => guide.inspectRecording(row)}><Icon name="clock" size={18} />{t('library:customizeTimer')}</button>}
          </li>)}
        </ul>)}
        <div className="library-nav">
          {guide.hasPrevious && <button className="secondary" disabled={guide.loading} onClick={guide.previousPage}>{t('library:previousRecordings')}</button>}
          {guide.next !== null && <button className="secondary" disabled={guide.loading} onClick={guide.nextPage}>{t('library:nextRecordings')}</button>}
        </div>
      </> : guide.timersOpen ? <>
        {!guide.loading && !guide.error && (!guide.timers.length
          ? <EmptyState icon="clock" title={t(guide.section === 'series' ? 'library:noSeriesTimers' : 'library:noRecordingTimers')} />
          : <ul className="live-list">
          {guide.timers.map(row => <li key={String(row.series) + row.id}><button data-live-item={row.id} onClick={() => guide.chooseTimer(row)}>
            <Icon name="clock" size={18} /><strong dir="auto">{row.title}</strong><span>{[row.series ? t('library:seriesTimer') : row.status, row.channelName,
              row.startIso && guide.formats.date.format(new Date(row.startIso)), programTime(guide, row, true)].filter(Boolean).join(' · ')}</span>
          </button></li>)}
        </ul>)}
      </> : <>
        {(channel || guide.channels.length > 0) && <div className="live-day">
          {channel && guide.calendar && <h2>{t('library:channelSchedule')}</h2>}
          {(channel || guide.section === 'grid') && guide.calendar
            ? <ChoiceMenu hideLabel label={t('library:guideDate')} value={guide.calendar.value} choices={guide.calendar.choices}
              onChange={value => { guide.selectDate(value); grid.current?.scrollTo({ left: 0 }); }} />
            : <h2>{guide.formats.date.format(new Date(guide.startIso))}{channel && ' · ' + t('library:channelSchedule')}</h2>}
          {(channel || guide.section === 'grid') && guide.dateError &&
            <button className="secondary" onClick={guide.retryDates}>{t('library:retryGuideDates')}</button>}
          {(channel || guide.section === 'grid') && <nav>
            <IconButton icon="chevron-left" label={t(channel ? 'library:guidePreviousDay' : 'library:guideEarlier')} onClick={() => guide.move(-1)} />
            <button className="secondary" onClick={() => { guide.now(); grid.current?.scrollTo({ left: 0 }); }}>{t('library:guideNow')}</button>
            <IconButton icon="chevron-right" label={t(channel ? 'library:guideNextDay' : 'library:guideLater')} onClick={() => guide.move(1)} />
          </nav>}
          {canWatch && channel && <button className="primary" disabled={guide.saving} data-live-item="watch" onClick={() => watch(channel)}>{t('library:watchChannel')}</button>}
          {channel && watchCopy}
        </div>}
        {!guide.loading && !guide.error && !guide.channels.length && <EmptyState icon={guide.favorites ? 'heart' : 'tv'}
          title={t(guide.favorites ? 'library:noFavoriteChannels' : 'library:noLiveChannels')} />}
        {guide.channels.length > 0 && (channel
          ? guide.byChannel.has(channel.id) ? <ul className="live-list">{guide.byChannel.get(channel.id)?.map(row => <li key={row.id}><button data-live-item={row.id} onClick={() => guide.chooseProgram(row)}>
            <Icon name="tv" size={18} /><strong dir="auto">{row.title}</strong><span>{programTime(guide, row, true)}</span></button></li>)}</ul>
            : !guide.loading && !guide.error && <EmptyState icon="clock" title={t('library:noGuidePrograms')} />
          : guide.section === 'grid' ? <ProgramGrid guide={guide} grid={grid} />
          : <ul className="live-stations">{guide.channels.map(item => {
            const airing = guide.section === 'onNow' ? guide.airing(item.id) : [];
            return <li key={item.id}>
              <div>
                <button className="live-station" data-live-item={'channel-' + item.id} onClick={() => guide.setChannel(item)}><bdi>{item.favorite && <Icon name="heart-filled" size={14} />} {channelLabel(item)}</bdi>
                  {guide.section === 'channels' && <small>{item.currentProgramTitle}</small>}</button>
                {airing.map(row => <button key={row.id} data-live-item={'show-' + row.id} className="live-airing" onClick={() => guide.chooseProgram(row)}>
                  <bdi>{row.title}</bdi><ProgramTags program={row} /><small>{programTime(guide, row, true)}</small>
                  <AiringProgress start={Date.parse(row.startIso)} end={Date.parse(row.endIso)} clock={guide.clock} /></button>)}
                {!airing.length && guide.section === 'onNow' && !guide.loading && !guide.error && <small>{t('library:noGuidePrograms')}</small>}
              </div>
              {canWatch && <IconButton icon="play" data-live-item={'play-' + item.id} label={t('library:watchChannel')} aria-description={channelLabel(item)} onClick={() => watch(item)} />}
            </li>;
          })}</ul>)}
        {!channel && <div className="library-nav">
          {guide.hasPrevious && <button className="secondary" disabled={guide.loading} onClick={guide.previousPage}>{t('library:previousChannels')}</button>}
          {guide.next !== null && <button className="secondary" disabled={guide.loading} onClick={guide.nextPage}>{t('library:nextChannels')}</button>}
        </div>}
      </>}
    </>}
  </section>;
}

function RecordingAction({ guide, action, label }: {
  guide: LiveGuide; action: NonNullable<LiveGuide['submission']>['action']; label: string;
}) {
  const t = useMessages(), id = useId(), button = useRef<HTMLButtonElement>(null);
  const submission = guide.submission?.action === action ? guide.submission : undefined;
  const pending = !!submission && !submission.error;
  useLayoutEffect(() => {
    const node = button.current;
    if (!node || !submission?.error || document.activeElement !== document.body && document.activeElement !== node) return;
    document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
    focusAndReveal(node);
  }, [submission, id]);
  // Reuse the original action after a failed write so edits and cancellation confirmation still apply.
  return <>
    <button ref={button} className={action === 'save' || guide.setup ? 'primary' : 'secondary'} data-danger={action === 'cancel' || undefined}
      disabled={guide.saving || action === 'save' && !guide.canSave || (action === 'program' || action === 'series') && !guide.canSchedule}
      aria-busy={pending || undefined}
      aria-describedby={submission?.error ? id : undefined}
      onClick={() => action === 'cancel' ? guide.requestCancel() : action === 'save' ? void guide.save() : void guide.schedule(action === 'series')}>
      <span>{action === 'program' && <Icon name="clock" size={16} />}{pending ? t('library:loading') : label}</span>
    </button>
    {submission?.error && <InlineError id={id}>{t(submission.error)}</InlineError>}
  </>;
}

function TimerField({ field }: { field: LiveGuide['fields'][number] }) {
  const t = useMessages(), id = useId();
  const label = t(field.label), original = field.original ?? 0;
  const restore = t('library:restoreTimerValue', { name: label, value: original });
  return <div className="live-field">
    <label htmlFor={id}>{label}</label>
    <NumberStepper step={field.step}
      decrease={{ label: t('admin:decrease', { name: label }), press: field.canDecrease ? () => field.stepBy(-1) : undefined }}
      increase={{ label: t('admin:increase', { name: label }), press: field.canIncrease ? () => field.stepBy(1) : undefined }}
      reset={{ label: restore, press: field.value === String(original) ? undefined : () => field.set(String(original)) }}>
      <input id={id} dir="ltr" type="text" inputMode={field.min < 0 ? 'text' : 'numeric'} value={field.value}
        aria-invalid={!field.valid} aria-describedby={field.valid ? undefined : id + '-error'}
        onChange={event => field.set(event.target.value)} />
    </NumberStepper>
    {!field.valid && <InlineError id={id + '-error'}>
      {!field.value ? t('fields:required') : Number(field.value) < field.min ? t('fields:minimum', { value: field.min })
        : t('library:timerRange', { min: field.min })}
    </InlineError>}
  </div>;
}

function SeriesRules({ guide }: { guide: LiveGuide }) {
  const t = useMessages(), filter = guide.dayFilter, dayError = useId();
  return <>
    {guide.settings?.recordAnyTime !== undefined && <Airtime guide={guide} start={guide.timer?.startIso ?? guide.program?.startIso} />}
    {filter && <MultiChoiceMenu label={t('library:recordingDays')} choices={filter.choices} value={filter.days} onChange={filter.set} />}
    {filter && !filter.days.length && <InlineError id={dayError}>{t('library:selectDay')}</InlineError>}
    {guide.switches.map(option => <SettingSwitch key={option.label} label={t(option.label)}
      checked={option.checked} onChange={option.toggle} />)}
  </>;
}

function Airtime({ guide, start }: { guide: LiveGuide; start?: string }) {
  const t = useMessages(), utc = guide.basis === 'utc';
  return <>
    <ChoiceMenu label={t('library:seriesTimer')} value={guide.anyTime ? 'any' : 'fixed'}
      choices={[{ value: 'any', label: t('library:anyAirtime') }, { value: 'fixed', label: t(guide.fixedLabel) }]}
      onChange={value => guide.setAnyTime(value === 'any')} />
    {!guide.anyTime && <p>{utc && start && <strong>{guide.formats.utc.format(new Date(start))}. </strong>}
      {t(guide.fixedNotice)}</p>}
  </>;
}

function LiveSummary({ guide, title, program, timer }: {
  guide: LiveGuide; title?: string; program?: SourceEpgProgram; timer?: LiveGuide['timer'];
}) {
  const t = useMessages(), detail = program ?? timer;
  return <div className="live-summary">
    {title && <strong dir="auto">{title}</strong>}
    {detail?.startIso && <div className="live-date" title={programTime(guide, detail)}>
      <span>{guide.formats.date.format(new Date(detail.startIso))}</span>
      <span>{programTime(guide, detail, true)}</span>
    </div>}
    {program && <ProgramTags program={program} />}
    {program && <AiringProgress start={Date.parse(program.startIso)} end={Date.parse(program.endIso)} clock={guide.clock} />}
    {timer?.status && <span>{timer.status}</span>}
    {timer?.series && <span>{[t('library:seriesTimer'), timer.days && recordingDays(timer.days, guide.locale, t('library:everyDay'))].filter(Boolean).join(' · ')}</span>}
  </div>;
}

function ProgramTags({ program }: { program: SourceEpgProgram }) {
  const t = useMessages();
  const tags = programTags(program);
  return tags.length ? <span className="live-tags">{tags.map(key => <span key={key}>{t(key)}</span>)}</span> : null;
}

function AiringProgress({ start, end, clock }: { start: number; end: number; clock: number }) {
  if (!(start <= clock && clock < end)) return null;
  return <span aria-hidden="true" className="live-elapsed"><i style={{ width: (clock - start) / (end - start) * 100 + '%' }} /></span>;
}

function revealItem(target: HTMLElement, grid: HTMLDivElement | null) {
  const options = { block: 'nearest', inline: 'nearest' } as const;
  target.scrollIntoView(options);
  // The page and the grid scroll separately. Keep the time axis and the focused row between both bars.
  if (grid?.contains(target)) grid.scrollIntoView(options);
}

function GuideChannel({ channel, style }: { channel: SourceChannelEntry; style: LiveGuide['guideChannelStyle'] }) {
  const [failed, setFailed] = useState<string>();
  const logo = style !== 'name' && channel.logoUrl !== failed ? channel.logoUrl : undefined;
  return <span>
    {(channel.number || channel.favorite) && <small>{channel.favorite && <Icon name="heart-filled" size={13} />} {channel.number}</small>}
    {logo && <NetworkImage className="live-logo" src={logo} alt="" referrerPolicy="no-referrer" loading="lazy"
      onError={() => setFailed(logo)} />}
    {(!logo || style === 'both') && <bdi>{channel.name}</bdi>}
  </span>;
}

function ProgramGrid({ guide, grid }: { guide: LiveGuide; grid: RefObject<HTMLDivElement | null> }) {
  const t = useMessages(), { rows: listings, ticks, now } = useGuideGrid(guide);
  const axis = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = axis.current!, scroller = grid.current!;
    const measure = () => {
      setWidth(node.clientWidth);
      const active = document.activeElement;
      if (active instanceof HTMLButtonElement && node.parentElement?.contains(active)) revealItem(active, scroller);
    };
    const observer = new ResizeObserver(measure);
    const drag = bindRailDrag(scroller);
    scroller.addEventListener('keydown', drag.stop, true);
    observer.observe(node);
    observer.observe(scroller);
    measure();
    return () => {
      observer.disconnect();
      scroller.removeEventListener('keydown', drag.stop, true);
      drag.release();
    };
  }, [grid]);
  const rows = useMemo(() => listings.map(({ channel, cells }) => ({
    channel, ...groupGuidePrograms(cells, ticks, width),
  })), [listings, ticks, width]);
  const [slot, setSlot] = useState<{ index: number; start: number; id: string }>();
  const targets = useRef(new Map<string, HTMLButtonElement>());
  const cursor = useRef<number | undefined>(undefined);
  const moving = useRef(false);
  const changes = offsetChanges(guide.startIso, guide.endIso);
  const zone = guide.formats.time.formatToParts(Date.parse(guide.startIso)).find(part => part.type === 'timeZoneName')?.value;
  const key = (index: number, item?: Placement) => index + ':' + (item?.program.id ?? '');
  const target = (index: number, item?: Placement) => (node: HTMLButtonElement | null) => {
    if (node) targets.current.set(key(index, item), node);
    else targets.current.delete(key(index, item));
  };
  function arrow(event: KeyboardEvent, index: number, item?: Placement) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    const cells = rows[index]!.cells;
    const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown';
    const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    if (!vertical && !horizontal) return;
    const direction = vertical ? event.key === 'ArrowUp' ? -1 : 1
      : (event.key === 'ArrowLeft') !== (getComputedStyle(event.currentTarget).direction === 'rtl') ? -1 : 1;
    const dest = vertical ? index + direction : index;
    if (!rows[dest]) return;
    let next: Placement | undefined;
    if (vertical) {
      if (item) cursor.current ??= (item.first + item.last) / 2;
      if (cursor.current !== undefined) next = adjacentProgram(rows[dest]!.cells, cursor.current);
    } else {
      const current = item ? cells.indexOf(item) : -1;
      next = cells[current + direction];
      if (!next && current + direction !== -1) return;
      cursor.current = undefined;
    }
    const node = targets.current.get(key(dest, next));
    if (!node) return;
    event.preventDefault(); event.stopPropagation();
    moving.current = true;
    node.focus({ preventScroll: true });
    moving.current = false;
  }
  const bucket = slot && listings[slot.index];
  return <><div className="live-scroll rail-track" ref={grid}><div className="live-grid" onFocus={event => {
    if (!moving.current) cursor.current = undefined;
    if (moving.current || event.target.matches(':focus-visible, [data-gamepad] :focus')) revealItem(event.target, grid.current);
  }}>
    <div className="live-axis-corner" aria-hidden="true">{!changes && zone}</div><div className="live-axis" ref={axis}>
      {ticks.map(tick => <time dateTime={new Date(tick).toISOString()} key={tick}><span>{(changes ? guide.formats.time : guide.formats.wall).format(tick)}</span></time>)}
      {now !== undefined && <i className="live-now" aria-hidden="true" style={{ insetInlineStart: now + '%' }} />}
    </div>
    {rows.map(({ channel, cells, lanes, hasBrief }, index) => <div className="live-row" key={channel.id}>
      <button ref={target(index)} className="live-channel" data-live-item={'channel-' + channel.id} onClick={() => guide.setChannel(channel)}
        onKeyDown={event => arrow(event, index)} aria-label={channelLabel(channel)} title={channelLabel(channel)}>
        <GuideChannel channel={channel} style={guide.guideChannelStyle} /></button>
      <div className="live-programs" style={{ height: 'calc(' + (cells.length ? lanes : 1) + ' * var(--lane)' + (hasBrief ? ' + var(--brief)' : '') + ')' }}>
        {!guide.loading && !guide.error && !cells.length && <span>{t('library:noGuidePrograms')}</span>}
        {cells.map(item => {
          const { program, first, left, lane, width, brief } = item;
          const extra = brief && brief.count > 1 ? ' +' + (brief.count - 1) : '';
          const name = [program.title + extra, programTime(guide, program), ...programTags(program).map(id => t(id))].join(' · ');
          return <button key={program.id} data-live-item={'show-' + program.id} ref={target(index, item)} title={name} aria-label={name}
            className={brief ? 'live-brief' : undefined} aria-haspopup={brief ? 'dialog' : undefined}
            onKeyDown={event => arrow(event, index, item)}
            onClick={() => brief ? setSlot({ index, start: brief.start, id: program.id }) : guide.chooseProgram(program)}
            style={{ insetInlineStart: left + '%', top: 'calc(' + (brief ? lanes : lane) + ' * var(--lane))', width: width + '%' }}>
            {brief ? <>
              <span><b dir="auto">{program.title}</b><small>{programTime(guide, program, true)}</small></span>
              {extra && <bdi>{extra}</bdi>}<Icon name="chevron-right" size={16} />
            </> : <>
              <span className="live-cell-text"><b dir="auto">{program.title}</b><small>{programTime(guide, program, true)}</small>
                <ProgramTags program={program} /></span>
              <AiringProgress start={first} end={item.last} clock={guide.clock} />
            </>}
          </button>;
        })}
      </div>
    </div>)}
  </div></div>
    {slot && bucket && <Modal navigation={{ icon: 'close' }} dismissOnBackdrop
      title={channelLabel(bucket.channel) + ' · ' + (changes ? guide.formats.time : guide.formats.wall).format(slot.start)}
      onCancel={() => setSlot(undefined)}>
      <ul className="live-slot-list">{bucket.cells.filter(item => item.first < slot.start + 1800000 && item.last > slot.start)
        .map(({ program }) => <li key={program.id}><button data-live-item={'show-' + slot.id} onClick={() => { setSlot(undefined); guide.chooseProgram(program); }}>
          <strong dir="auto">{program.title}</strong><small>{programTime(guide, program, true)}</small><ProgramTags program={program} />
        </button></li>)}</ul>
    </Modal>}
  </>;
}
