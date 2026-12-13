import { useBackAction } from '@mediamanager/app-state/back-stack';
import { adjacentProgram, channelLabel, guideSections, programTags, programTime, useGuideGrid, useLiveGuide, type LiveGuide, type LiveTvLibrary, type Placement } from '@mediamanager/app-state/live-tv';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceMediaCard, SourceChannelEntry, SourceEpgProgram, SourceRecordingEntry } from '@mediamanager/plugin-sdk';
import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { Modal } from './modal';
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
  const [watching, watch] = useState<SourceChannelEntry | undefined>(() => target?.kind === 'channel' || target?.channelId ?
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
  const title = watching ? channelLabel(watching) : recording?.title ?? program?.title ?? timer?.title ??
    (channel ? channelLabel(channel) : t(guide.sectionTitle));
  const selectedChannel = program && guide.channels.find(row => row.id === program.channelId);
  return <section className="server-library live-guide" aria-label={t('library:liveTv')}>
    <header className="library-heading">
      <h1 dir="auto">{title}</h1>
      <div className="library-nav">
        {!recording && !watching && !program && !timer && !channel && slots.length > 1 && <ChoiceMenu label={t('library:activeSource')}
          value={slot.slotId} choices={slots.map(s => ({ value: s.slotId, label: s.username ? s.serverName + ' · ' + s.username : s.serverName }))} onChange={choose} />}
        <button className="secondary" disabled={guide.saving} onClick={back}>{t(recording || watching || program || timer || channel || guide.timersOpen || guide.isRecordings ? 'library:guideBack' : 'common:close')}</button>
      </div>
    </header>
    {recording ? <LibraryMoviePlayer key={recording.id} movie={{ ...recording, type: 'recording', slotId: slot.slotId,
      versionId: recording.id, versions: [], chapters: [] }} source={source} release={release} disabled={false}
      playback={playback} onStopped={back} /> : watching ? <LibraryMoviePlayer key={watching.id} movie={{ type: 'channel', id: watching.id, title: watching.name, slotId: slot.slotId }}
      source={source} release={release} disabled={false} playback={playback} onStopped={() => watch(undefined)} /> : <>
      {!detail && !channel && <nav className="live-sections" aria-label={t('library:liveTv')}>
        {guide.sections.map(name => <button key={name} aria-current={guide.section === name ? 'page' : undefined}
          onClick={() => guide.setSection(name)}>{t(guideSections[name])}</button>)}
      </nav>}
      {guide.error && <p role="alert">{t(guide.error)} <button className="secondary" onClick={guide.refresh}>{t('common:retry')}</button></p>}
      {guide.notice && <p role="status">{t(guide.notice)}</p>}
      {detail ? <div className="library-detail">
        <p>{selectedChannel ? channelLabel(selectedChannel) : timer?.channelName}</p>
        {detail.startIso && <p>{guide.formats.date.format(new Date(detail.startIso))} · {programTime(guide, detail)}</p>}
        {program && <ProgramTags program={program} />}
        {program?.overview && <p dir="auto">{program.overview}</p>}
        {timer?.status && <p>{timer.status}</p>}
        {timer?.series && <p>{t('library:seriesTimer')}{timer.days?.length ? ' · ' + timer.days.join(', ') : ''}</p>}
        {selectedChannel && program && Date.parse(program.startIso) <= Date.now() && Date.parse(program.endIso) > Date.now() &&
          <button className="primary" onClick={() => watch(selectedChannel)}>{t('library:watchChannel')}</button>}
        {program?.timerId && <p>{t('library:recordingScheduled')}</p>}
        <fieldset className="live-recording" disabled={guide.saving}>
          {canRecord && program && Date.parse(program.endIso) > Date.now() && <>
            {!program.timerId && <button className="secondary" onClick={() => void guide.schedule(false)}>{t('library:recordProgram')}</button>}
            {program.isSeries && !program.seriesTimerId && <>
              <Airtime guide={guide} start={program.startIso} />
              <button className="secondary" onClick={() => void guide.schedule(true)}>{t('library:recordSeries')}</button>
            </>}
          </>}
          {canRecord && timer && <>
            {timer.series && <Airtime guide={guide} start={timer.startIso} />}
            {guide.fields.map(field => <label key={field.label}>{t(field.label)}
              <input type="text" inputMode={field.min < 0 ? 'text' : 'numeric'} value={field.value} aria-invalid={!field.valid}
                onChange={event => field.set(event.target.value)} />
              {!field.valid && <span role="alert">{t('library:timerRange', { min: field.min })}</span>}
            </label>)}
            <div className="library-nav">
              <button className="secondary" disabled={!guide.valid} onClick={() => void guide.save()}>{t('library:saveTimer')}</button>
              <button className="secondary" onClick={() => setConfirm(true)}>
                {t(timer.series ? 'library:cancelSeriesTimer' : 'library:cancelTimer')}</button>
            </div>
            {confirm && <Modal alert title={t(timer.series ? 'library:cancelSeriesTimer' : 'library:cancelTimer')} onCancel={() => setConfirm(false)}>
              <p dir="auto">{timer.title}</p>
              <p>{t(timer.series ? 'library:cancelSeriesNotice' : 'library:cancelOneNotice')}</p>
              <div className="library-nav">
                <button className="secondary" onClick={() => setConfirm(false)}>{t('common:cancel')}</button>
                <button className="primary" onClick={() => { setConfirm(false); void guide.cancel(); }}>{t('library:confirmCancelTimer')}</button>
              </div>
            </Modal>}
          </>}
        </fieldset>
      </div> : guide.isRecordings ? <>
        <button className="secondary" onClick={guide.refresh}>{t('library:guideRefresh')}</button>
        {guide.loading ? <p role="status">{t('library:loading')}</p> : !guide.error && <ul className="library-movies">
          {guide.recordings.map(row => <li key={row.id}><button disabled={!row.canPlay} onClick={() => play(row)}>
            <span dir="auto">{row.title}</span>
            <span>{[t(row.inProgress ? 'library:recordingActive' : 'library:recorded'), row.channelName,
              row.recordedAt && guide.formats.date.format(new Date(row.recordedAt))].filter(Boolean).join(' · ')}</span>
          </button></li>)}
          {!guide.recordings.length && <li>{t('library:noRecordings')}</li>}
        </ul>}
        <div className="library-nav">
          {guide.hasPrevious && <button className="secondary" disabled={guide.loading} onClick={guide.previousPage}>{t('library:previousRecordings')}</button>}
          {guide.next !== null && <button className="secondary" disabled={guide.loading} onClick={guide.nextPage}>{t('library:nextRecordings')}</button>}
        </div>
      </> : guide.timersOpen ? <>
        <button className="secondary" onClick={guide.refresh}>{t('library:guideRefresh')}</button>
        {guide.loading ? <p role="status">{t('library:loading')}</p> : !guide.error && <ul className="library-movies">
          {guide.timers.map(row => <li key={String(row.series) + row.id}><button onClick={() => { setConfirm(false); guide.chooseTimer(row); }}>
            <span dir="auto">{row.title}</span><span>{[row.series ? t('library:seriesTimer') : row.status, row.channelName,
              row.startIso && guide.formats.date.format(new Date(row.startIso)), programTime(guide, row)].filter(Boolean).join(' · ')}</span>
          </button></li>)}
          {!guide.timers.length && <li>{t(guide.section === 'series' ? 'library:noSeriesTimers' : 'library:noRecordingTimers')}</li>}
        </ul>}
      </> : <>
        <nav className="library-nav">
          {(channel || guide.section === 'grid') && <>
          <button className="secondary" onClick={() => guide.move(-1)}>{t(channel ? 'library:guidePreviousDay' : 'library:guideEarlier')}</button>
          <button className="secondary" onClick={guide.now}>{t('library:guideNow')}</button>
          <button className="secondary" onClick={() => guide.move(1)}>{t(channel ? 'library:guideNextDay' : 'library:guideLater')}</button>
          </>}
          <button className="secondary" onClick={guide.refresh}>{t('library:guideRefresh')}</button>
          {channel && <button className="primary" onClick={() => watch(channel)}>{t('library:watchChannel')}</button>}
        </nav>
        <h2>{guide.formats.date.format(new Date(guide.startIso))}{channel && ' · ' + t('library:channelSchedule')}</h2>
        {guide.loading && <p role="status">{t('library:loading')}</p>}
        {(!guide.loading && !guide.error || guide.channels.length > 0) && (channel
          ? <ul className="library-movies">{guide.byChannel.get(channel.id)?.map(row => <li key={row.id}><button onClick={() => guide.chooseProgram(row)}>
            <span dir="auto">{row.title}</span><span>{programTime(guide, row)}</span></button></li>) ?? (!guide.loading && !guide.error && <li>{t('library:noGuidePrograms')}</li>)}</ul>
          : guide.section === 'grid' ? <ProgramGrid guide={guide} />
          : <ul className="library-movies">{guide.channels.map(item => {
            const airing = guide.section === 'onNow' ? guide.airing(item.id) : [];
            return <li key={item.id}>
              <button onClick={() => guide.setChannel(item)}><bdi>{channelLabel(item)}</bdi>
                {guide.section === 'channels' && <small>{item.currentProgramTitle}</small>}</button>
              {airing.map(row => <button key={row.id} onClick={() => guide.chooseProgram(row)}>
                <bdi>{row.title}</bdi><small>{programTime(guide, row)}</small><ProgramTags program={row} /></button>)}
              {!airing.length && guide.section === 'onNow' && !guide.loading && <span>{t('library:noGuidePrograms')}</span>}
              <button onClick={() => watch(item)}>{t('library:watchChannel')}</button>
            </li>;
          })}{!guide.channels.length && <li>{t('library:noLiveChannels')}</li>}</ul>)}
        {!channel && <div className="library-nav">
          {guide.hasPrevious && <button className="secondary" disabled={guide.loading} onClick={guide.previousPage}>{t('library:previousChannels')}</button>}
          {guide.next !== null && <button className="secondary" disabled={guide.loading} onClick={guide.nextPage}>{t('library:nextChannels')}</button>}
        </div>}
      </>}
    </>}
  </section>;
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

function ProgramTags({ program }: { program: SourceEpgProgram }) {
  const t = useMessages();
  return <span className="live-tags">{programTags(program).map(key => <span key={key}>{t(key)}</span>)}</span>;
}

function ProgramGrid({ guide }: { guide: LiveGuide }) {
  const t = useMessages(), { rows, ticks, now } = useGuideGrid(guide);
  const [slot, setSlot] = useState<{ index: number; start: number }>();
  const targets = useRef(new Map<string, HTMLButtonElement>());
  const cursor = useRef<number | undefined>(undefined);
  const moving = useRef(false);
  if (!rows.length) return <p>{t('library:noLiveChannels')}</p>;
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
  const bucket = slot && rows[slot.index];
  return <div className="live-scroll"><div className="live-grid">
    <div className="live-axis-corner" aria-hidden="true" /><div className="live-axis">
      {ticks.map(tick => <time dateTime={new Date(tick).toISOString()} key={tick}>{guide.formats.time.format(tick)}</time>)}
    </div>
    {rows.map(({ channel, cells, lanes }, index) => <div className="live-row" key={channel.id}>
      <button ref={target(index)} className="live-channel" onClick={() => guide.setChannel(channel)}
        onFocus={() => { if (!moving.current) cursor.current = undefined; }}
        onKeyDown={event => arrow(event, index)}><bdi>{channelLabel(channel)}</bdi></button>
      <div className="live-programs" style={{ height: 'calc(' + lanes + ' * var(--lane))' }}>
        {!guide.loading && !guide.error && !cells.length && <span>{t('library:noGuidePrograms')}</span>}
        {cells.map(item => {
          const { program, first, left, lane, width } = item;
          const name = [program.title, programTime(guide, program), ...programTags(program).map(id => t(id))].join(' · ');
          return <button key={program.id} ref={target(index, item)} title={name} aria-label={name}
            onKeyDown={event => arrow(event, index, item)}
            onFocus={() => { if (!moving.current) cursor.current = undefined; }}
            onClick={event => {
              if (event.currentTarget.getBoundingClientRect().width < 44) {
                setSlot({ index, start: ticks.findLast(tick => tick <= first)! });
              } else guide.chooseProgram(program);
            }}
            style={{ insetInlineStart: left + '%', top: 'calc(' + lane + ' * var(--lane))', width: width + '%' }}>
            <span className="live-cell-text"><b dir="auto">{program.title}</b><small>{programTime(guide, program)}</small>
              <ProgramTags program={program} /></span>
          </button>;
        })}
        {now !== undefined && <i className="live-now" aria-hidden="true" style={{ insetInlineStart: now + '%' }} />}
      </div>
    </div>)}
  </div>
    {slot && bucket && <Modal title={channelLabel(bucket.channel) + ' · ' + guide.formats.time.format(slot.start)}
      onCancel={() => setSlot(undefined)}>
      <ul className="library-movies">{bucket.cells.filter(item => item.first < slot.start + 1800000 && item.last > slot.start)
        .map(({ program }) => <li key={program.id}><button onClick={() => { setSlot(undefined); guide.chooseProgram(program); }}>
          <bdi>{program.title}</bdi><small>{programTime(guide, program)}</small><ProgramTags program={program} />
        </button></li>)}</ul>
      <button className="secondary" onClick={() => setSlot(undefined)}>{t('common:close')}</button>
    </Modal>}
  </div>;
}
