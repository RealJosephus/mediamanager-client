import { accountChoices } from '@mediamanager/app-state/accounts';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { adjacentProgram, channelLabel, groupGuidePrograms, guideSections, offsetChanges, programTags, programTime, recordingDays, recordingInfo, useGuideGrid, useLiveGuide, type LiveGuide, type LiveTvLibrary, type Placement } from '@mediamanager/app-state/live-tv';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceMediaCard, SourceChannelEntry, SourceEpgProgram, SourceRecordingEntry } from '@mediamanager/plugin-sdk';
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Icon } from './icon';
import { EmptyState } from './empty-state';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { Modal } from './modal';
import { IconButton, LibraryHeading } from './library-heading';
import { CatalogTabs } from './catalog-rail';
import { ChoiceMenu } from './selection-controls';
import './library-live-tv.css';

type Props = { source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string;
  target?: SourceMediaCard; playback?: LibraryPlaybackBackend; locale: string; hourCycle?: 'auto' | 'h23' | 'h12'; close(): void };

export default function LibraryLiveTv(props: Props) {
  const [chosen, choose] = useState(props.currentSlot);
  const slot = props.slots.find(row => row.slotId === chosen) ?? props.slots[0];
  if (!slot) return null;
  return <Guide key={slot.slotId} {...props} slot={slot} choose={choose} />;
}

function Guide({ source, target, slots, slot, playback, locale, hourCycle = 'auto', choose, close }: Props & { slot: ConnectionSlot; choose(id: string): void }) {
  const t = useMessages();
  const api = useMemo<LiveTvLibrary>(() => ({
    liveChannels: (...args) => source.call('liveChannels', ...args),
    livePrograms: (...args) => source.call('livePrograms', ...args),
    recordings: (...args) => source.call('recordings', ...args),
    recordingTimers: (...args) => source.call('recordingTimers', ...args),
    scheduleRecording: (...args) => source.call('scheduleRecording', ...args),
    editRecordingTimer: (...args) => source.call('editRecordingTimer', ...args),
    cancelRecordingTimer: (...args) => source.call('cancelRecordingTimer', ...args),
  }), [source]);
  const guide = useLiveGuide(api, slot.slotId, locale, hourCycle);
  const grid = useRef<HTMLDivElement>(null);
  const [watching, watch] = useState<SourceChannelEntry | undefined>(() => target?.kind === 'channel' || target?.kind === 'program' && target.channelId ?
    { id: target.channelId ?? target.id, name: target.title } : undefined);
  const [recording, play] = useState<SourceRecordingEntry | undefined>(() => target?.kind === 'recording' ?
    { ...target, inProgress: true, canPlay: target.playable } : undefined);
  const release = useRef<(() => Promise<boolean>) | null>(null);
  const [confirm, setConfirm] = useState(false);
  const canRecord = slot.capabilities.includes('manageRecordings');
  const { program, timer, channel } = guide;
  const detail = program ?? timer;
  const back = () => {
    if (target && (recording || watching)) { close(); return; }
    if (recording) { play(undefined); guide.refresh(); }
    else if (watching) watch(undefined);
    else if (confirm) setConfirm(false);
    else if (!guide.back()) close();
  };
  useBackAction('page', () => { if (!guide.saving) back(); }, 1 + Number(!!(program || timer || channel)) + Number(guide.timersOpen || guide.isRecordings));
  const title = detail?.title ?? (channel ? channelLabel(channel) : t('library:liveTv'));
  const movie = recording ? { ...recording, type: 'recording' as const, slotId: slot.slotId,
    versionId: recording.id, versions: [], chapters: [] } : watching ?
    { type: 'channel' as const, id: watching.id, title: channelLabel(watching), slotId: slot.slotId } : undefined;
  const onAir = watching && guide.airing(watching.id);
  const airing = onAir?.find(row => row.id === program?.id) ?? onAir?.[0];
  const selectedChannel = program && guide.channels.find(row => row.id === program.channelId);
  const station = selectedChannel ? channelLabel(selectedChannel) : timer?.channelName;
  const screen = movie ? 'player' : detail ? 'detail' : channel ? 'schedule' : guide.section;
  const root = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const entries = useRef(new Map<string, { key: string; top?: number; left?: number }>());
  // A programme can open a player, and a channel can open a programme. Restore one level at a time.
  useLayoutEffect(() => {
    const saved = entries.current.get(screen);
    if (!saved) {
      if (screen !== 'player' && document.activeElement === document.body) heading.current?.focus();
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
      (grid.current ?? target)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [screen, guide.loading]);
  return <section ref={root} className="server-library library-page live-guide" aria-label={t('library:liveTv')}
    onClickCapture={event => {
      const key = (event.target as Element).closest<HTMLButtonElement>('button[data-live-item]')?.dataset.liveItem;
      if (key) entries.current.set(screen, { key, top: grid.current?.scrollTop, left: grid.current?.scrollLeft });
    }}>
    {movie ? <>
      <LibraryMoviePlayer key={movie.id} movie={movie} source={source} release={release} disabled={false} playback={playback} onStopped={back} />
      {recording && !target && <p className="live-summary">{recordingInfo(guide, recording, t)}</p>}
      {airing ? <LiveSummary guide={guide} title={airing.title} program={airing} />
        : watching?.currentProgramTitle && <LiveSummary guide={guide} title={watching.currentProgramTitle} />}
    </> : <>
      <LibraryHeading heading={heading} title={title} action={{ label: t('library:guideBack'), disabled: guide.saving, run: back }}>
        {!detail && <>
          {!channel && slots.length > 1 && <ChoiceMenu hideLabel label={t('library:activeSource')}
            value={slot.slotId} choices={accountChoices(slots, locale)} onChange={choose} />}
          <IconButton icon="reload" label={t('library:guideRefresh')} onClick={guide.refresh} />
        </>}
      </LibraryHeading>
      {!detail && !channel && <CatalogTabs label={t('library:liveTv')} selected={guide.section}>
        {guide.sections.map(name => <button key={name} aria-current={guide.section === name ? 'page' : undefined}
          onClick={() => guide.setSection(name)}>{t(guideSections[name])}</button>)}
      </CatalogTabs>}
      {guide.error && !detail && !guide.channels.length
        ? <EmptyState role="alert" icon="tv" title={t(guide.error)}>
          <button className="secondary" onClick={guide.refresh}>{t('common:retry')}</button>
        </EmptyState>
        : guide.error && <p role="alert">{t(guide.error)} <button className="secondary" onClick={guide.refresh}>{t('common:retry')}</button></p>}
      {guide.notice && <p role="status">{t(guide.notice)}</p>}
      {detail ? <div className="live-detail">
        <LiveSummary guide={guide} title={station} program={program} timer={timer} />
        {program?.overview && <p dir="auto">{program.overview}</p>}
        {program && <div className="library-nav">
          {selectedChannel && Date.parse(program.startIso) <= Date.now() && Date.parse(program.endIso) > Date.now() &&
            <button className="primary" data-live-item="watch" onClick={() => watch(selectedChannel)}><Icon name="play" size={16} />{t('library:watchChannel')}</button>}
          {!program.timerId && !program.recording && canRecord && Date.parse(program.endIso) > Date.now() &&
              <button className="secondary" disabled={guide.saving} onClick={() => void guide.schedule(false)}>
                <Icon name="clock" size={16} />{t('library:recordProgram')}</button>}
        </div>}
        <fieldset className="live-recording" disabled={guide.saving}>
          {canRecord && program?.isSeries && !program.seriesTimerId && Date.parse(program.endIso) > Date.now() && <>
            <Airtime guide={guide} start={program.startIso} />
            <button className="secondary" onClick={() => void guide.schedule(true)}>{t('library:recordSeries')}</button>
          </>}
          {canRecord && timer && <>
            {timer.series && <Airtime guide={guide} start={timer.startIso} />}
            {guide.fields.map(field => <TimerField key={field.label} field={field} />)}
            <div className="library-nav live-save">
              <button className="primary" disabled={!guide.valid} onClick={() => void guide.save()}>{t('library:saveTimer')}</button>
              <button className="secondary" onClick={() => setConfirm(true)}>
                {t(timer.series ? 'library:cancelSeriesTimer' : 'library:cancelTimer')}</button>
            </div>
            {confirm && <Modal alert className="live-confirm" title={t(timer.series ? 'library:cancelSeriesTimer' : 'library:cancelTimer')} onCancel={() => setConfirm(false)}>
              <strong dir="auto">{timer.title}</strong>
              <p>{t(timer.series ? 'library:cancelSeriesNotice' : 'library:cancelOneNotice')}</p>
              <div className="library-nav">
                <button className="secondary" onClick={() => setConfirm(false)}>{t('library:keepTimer')}</button>
                <button className="primary" onClick={() => { setConfirm(false); void guide.cancel(); }}>{t('library:confirmCancelTimer')}</button>
              </div>
            </Modal>}
          </>}
        </fieldset>
      </div> : guide.isRecordings ? <>
        {guide.loading ? <p role="status">{t('library:loading')}</p> : !guide.error && (!guide.recordings.length
          ? <EmptyState icon="film" title={t('library:noRecordings')} /> : <ul className="live-list">
          {guide.recordings.map(row => <li key={row.id}><button data-live-item={row.id} disabled={!row.canPlay} onClick={() => play(row)}>
            <Icon name="play" size={18} /><strong dir="auto">{row.title}</strong>
            <span>{recordingInfo(guide, row, t)}</span>
          </button></li>)}
        </ul>)}
        <div className="library-nav">
          {guide.hasPrevious && <button className="secondary" disabled={guide.loading} onClick={guide.previousPage}>{t('library:previousRecordings')}</button>}
          {guide.next !== null && <button className="secondary" disabled={guide.loading} onClick={guide.nextPage}>{t('library:nextRecordings')}</button>}
        </div>
      </> : guide.timersOpen ? <>
        {guide.loading ? <p role="status">{t('library:loading')}</p> : !guide.error && (!guide.timers.length
          ? <EmptyState icon="clock" title={t(guide.section === 'series' ? 'library:noSeriesTimers' : 'library:noRecordingTimers')} />
          : <ul className="live-list">
          {guide.timers.map(row => <li key={String(row.series) + row.id}><button data-live-item={row.id} onClick={() => { setConfirm(false); guide.chooseTimer(row); }}>
            <Icon name="clock" size={18} /><strong dir="auto">{row.title}</strong><span>{[row.series ? t('library:seriesTimer') : row.status, row.channelName,
              row.startIso && guide.formats.date.format(new Date(row.startIso)), programTime(guide, row, true)].filter(Boolean).join(' · ')}</span>
          </button></li>)}
        </ul>)}
      </> : <>
        {(channel || guide.channels.length > 0) && <div className="live-day">
          <h2>{guide.formats.date.format(new Date(guide.startIso))}{channel && ' · ' + t('library:channelSchedule')}</h2>
          {(channel || guide.section === 'grid') && <nav>
            <IconButton icon="chevron-left" label={t(channel ? 'library:guidePreviousDay' : 'library:guideEarlier')} onClick={() => guide.move(-1)} />
            <button className="secondary" onClick={() => { guide.now(); grid.current?.scrollTo({ left: 0 }); }}>{t('library:guideNow')}</button>
            <IconButton icon="chevron-right" label={t(channel ? 'library:guideNextDay' : 'library:guideLater')} onClick={() => guide.move(1)} />
          </nav>}
          {channel && <button className="primary" data-live-item="watch" onClick={() => watch(channel)}>{t('library:watchChannel')}</button>}
        </div>}
        {guide.loading && <p role="status">{t('library:loading')}</p>}
        {!guide.loading && !guide.error && !guide.channels.length && <EmptyState icon="tv" title={t('library:noLiveChannels')} />}
        {guide.channels.length > 0 && (channel
          ? guide.byChannel.has(channel.id) ? <ul className="live-list">{guide.byChannel.get(channel.id)?.map(row => <li key={row.id}><button data-live-item={row.id} onClick={() => guide.chooseProgram(row)}>
            <Icon name="tv" size={18} /><strong dir="auto">{row.title}</strong><span>{programTime(guide, row, true)}</span></button></li>)}</ul>
            : !guide.loading && !guide.error && <EmptyState icon="clock" title={t('library:noGuidePrograms')} />
          : guide.section === 'grid' ? <ProgramGrid guide={guide} grid={grid} />
          : <ul className="live-stations">{guide.channels.map(item => {
            const airing = guide.section === 'onNow' ? guide.airing(item.id) : [];
            return <li key={item.id}>
              <div>
                <button className="live-station" data-live-item={'channel-' + item.id} onClick={() => guide.setChannel(item)}><bdi>{channelLabel(item)}</bdi>
                  {guide.section === 'channels' && <small>{item.currentProgramTitle}</small>}</button>
                {airing.map(row => <button key={row.id} data-live-item={'show-' + row.id} className="live-airing" onClick={() => guide.chooseProgram(row)}>
                  <bdi>{row.title}</bdi><ProgramTags program={row} /><small>{programTime(guide, row, true)}</small>
                  <AiringProgress start={Date.parse(row.startIso)} end={Date.parse(row.endIso)} clock={guide.clock} /></button>)}
                {!airing.length && guide.section === 'onNow' && !guide.loading && <small>{t('library:noGuidePrograms')}</small>}
              </div>
              <IconButton icon="play" data-live-item={'play-' + item.id} label={t('library:watchChannel')} aria-description={channelLabel(item)} onClick={() => watch(item)} />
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

function TimerField({ field }: { field: LiveGuide['fields'][number] }) {
  const t = useMessages(), id = useId();
  const label = t(field.label), original = field.original ?? 0;
  const restore = t('library:restoreTimerValue', { name: label, value: original });
  return <div className="live-field">
    <label htmlFor={id}>{label}</label>
    <div className="delay-stepper">
      <button type="button" className="secondary" aria-label={t('admin:decrease', { name: label })}
        disabled={field.valid && Number(field.value) <= field.min} onClick={() => field.stepBy(-1)}><bdi dir="ltr">−{field.step}</bdi></button>
      <input id={id} dir="ltr" type="text" inputMode={field.min < 0 ? 'text' : 'numeric'} value={field.value}
        aria-invalid={!field.valid} aria-describedby={field.valid ? undefined : id + '-error'}
        onChange={event => field.set(event.target.value)} />
      <button type="button" className="secondary" aria-label={t('admin:increase', { name: label })}
        disabled={field.valid && Number(field.value) >= 2147483647} onClick={() => field.stepBy(1)}><bdi dir="ltr">+{field.step}</bdi></button>
      <button type="button" className="secondary" disabled={field.value === String(original)}
        aria-label={restore} title={restore} onClick={() => field.set(String(original))}><Icon name="reload" size={17} /></button>
    </div>
    {!field.valid && <span id={id + '-error'} role="alert">
      {!field.value ? t('fields:required') : Number(field.value) < field.min ? t('fields:minimum', { value: field.min })
        : t('library:timerRange', { min: field.min })}
    </span>}
  </div>;
}

function Airtime({ guide, start }: { guide: LiveGuide; start?: string }) {
  const t = useMessages(), utc = guide.basis === 'utc';
  return <>
    <ChoiceMenu label={t('library:seriesTimer')} value={guide.anyTime ? 'any' : 'fixed'}
      choices={[{ value: 'any', label: t('library:anyAirtime') }, { value: 'fixed', label: t(utc ? 'library:originalUtcAirtime' : 'library:originalAirtime') }]}
      onChange={value => guide.setAnyTime(value === 'any')} />
    {!guide.anyTime && <p>{utc && start && <strong>{guide.formats.utc.format(new Date(start))}. </strong>}
      {t(utc ? 'library:fixedUtcNotice' : 'library:fixedServerNotice')}</p>}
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

function ProgramGrid({ guide, grid }: { guide: LiveGuide; grid: RefObject<HTMLDivElement | null> }) {
  const t = useMessages(), { rows: listings, ticks, now } = useGuideGrid(guide);
  const axis = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = axis.current!;
    const measure = () => setWidth(node.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, []);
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
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    moving.current = false;
  }
  const bucket = slot && listings[slot.index];
  return <div className="live-scroll" ref={grid}><div className="live-grid">
    <div className="live-axis-corner" aria-hidden="true">{!changes && zone}</div><div className="live-axis" ref={axis}>
      {ticks.map(tick => <time dateTime={new Date(tick).toISOString()} key={tick}>{(changes ? guide.formats.time : guide.formats.wall).format(tick)}</time>)}
      {now !== undefined && <i className="live-now" aria-hidden="true" style={{ insetInlineStart: now + '%' }} />}
    </div>
    {rows.map(({ channel, cells, lanes, hasBrief }, index) => <div className="live-row" key={channel.id}>
      <button ref={target(index)} className="live-channel" data-live-item={'channel-' + channel.id} onClick={() => guide.setChannel(channel)}
        onFocus={() => { if (!moving.current) cursor.current = undefined; }}
        onKeyDown={event => arrow(event, index)} aria-label={channelLabel(channel)} title={channelLabel(channel)}>
        {channel.number && <small>{channel.number}</small>}<bdi>{channel.name}</bdi></button>
      <div className="live-programs" style={{ height: 'calc(' + (cells.length ? lanes : 1) + ' * var(--lane)' + (hasBrief ? ' + var(--brief)' : '') + ')' }}>
        {!guide.loading && !guide.error && !cells.length && <span>{t('library:noGuidePrograms')}</span>}
        {cells.map(item => {
          const { program, first, left, lane, width, brief } = item;
          const extra = brief && brief.count > 1 ? ' +' + (brief.count - 1) : '';
          const name = [program.title + extra, programTime(guide, program), ...programTags(program).map(id => t(id))].join(' · ');
          return <button key={program.id} data-live-item={'show-' + program.id} ref={target(index, item)} title={name} aria-label={name}
            className={brief ? 'live-brief' : undefined} aria-haspopup={brief ? 'dialog' : undefined}
            onKeyDown={event => arrow(event, index, item)}
            onFocus={() => { if (!moving.current) cursor.current = undefined; }}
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
  </div>
    {slot && bucket && <Modal navigation={{ icon: 'close' }} dismissOnBackdrop
      title={channelLabel(bucket.channel) + ' · ' + (changes ? guide.formats.time : guide.formats.wall).format(slot.start)}
      onCancel={() => setSlot(undefined)}>
      <ul className="live-slot-list">{bucket.cells.filter(item => item.first < slot.start + 1800000 && item.last > slot.start)
        .map(({ program }) => <li key={program.id}><button data-live-item={'show-' + slot.id} onClick={() => { setSlot(undefined); guide.chooseProgram(program); }}>
          <strong dir="auto">{program.title}</strong><small>{programTime(guide, program, true)}</small><ProgramTags program={program} />
        </button></li>)}</ul>
    </Modal>}
  </div>;
}
