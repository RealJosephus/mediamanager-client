import { channelLabel, positionPrograms, programTime, useLiveGuide, type LiveGuide, type LiveTvLibrary } from '@mediamanager/app-state/live-tv';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceChannelEntry } from '@mediamanager/plugin-sdk';
import { useMemo, useRef, useState } from 'react';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { Modal } from './modal';
import { ChoiceMenu } from './selection-controls';
import './library-live-tv.css';

type Props = { source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string;
  playback?: LibraryPlaybackBackend; locale: string; close(): void };

export default function LibraryLiveTv(props: Props) {
  const [chosen, choose] = useState(props.currentSlot);
  const slot = props.slots.find(row => row.slotId === chosen) ?? props.slots[0];
  if (!slot) return null;
  return <Guide key={slot.slotId} {...props} slot={slot} choose={choose} />;
}

function Guide({ source, slots, slot, playback, locale, choose, close }: Props & { slot: ConnectionSlot; choose(id: string): void }) {
  const t = useMessages();
  const api = useMemo<LiveTvLibrary>(() => ({
    liveChannels: (...args) => source.call('liveChannels', ...args),
    livePrograms: (...args) => source.call('livePrograms', ...args),
    recordingTimers: (...args) => source.call('recordingTimers', ...args),
    scheduleRecording: (...args) => source.call('scheduleRecording', ...args),
    editRecordingTimer: (...args) => source.call('editRecordingTimer', ...args),
    cancelRecordingTimer: (...args) => source.call('cancelRecordingTimer', ...args),
  }), [source]);
  const guide = useLiveGuide(api, slot.slotId, locale);
  const [watching, watch] = useState<SourceChannelEntry>();
  const release = useRef<(() => Promise<boolean>) | null>(null);
  const [confirm, setConfirm] = useState(false);
  const canRecord = slot.capabilities.includes('manageRecordings');
  const { program, timer, channel } = guide;
  const detail = program ?? timer;
  const back = () => {
    if (watching) watch(undefined);
    else if (confirm) setConfirm(false);
    else if (!guide.back()) close();
  };
  const title = watching ? channelLabel(watching) : program?.title ?? timer?.title ??
    (guide.timersOpen ? t('library:recordingTimers') : channel ? channelLabel(channel) : t('library:programGuide'));
  const selectedChannel = program && guide.channels.find(row => row.id === program.channelId);
  return <section className="server-library live-guide" aria-label={t('library:liveTv')}>
    <header className="library-heading">
      <h1 dir="auto">{title}</h1>
      <div className="library-nav">
        {!watching && !program && !timer && !channel && slots.length > 1 && <ChoiceMenu label={t('library:activeSource')}
          value={slot.slotId} choices={slots.map(s => ({ value: s.slotId, label: s.username ? s.serverName + ' · ' + s.username : s.serverName }))} onChange={choose} />}
        <button className="secondary" disabled={guide.saving} onClick={back}>{t(watching || program || timer || channel || guide.timersOpen ? 'library:guideBack' : 'common:close')}</button>
      </div>
    </header>
    {watching ? <LibraryMoviePlayer key={watching.id} movie={{ type: 'channel', id: watching.id, title: watching.name, slotId: slot.slotId }}
      source={source} release={release} disabled={false} playback={playback} onStopped={() => watch(undefined)} /> : <>
      {guide.error && <p role="alert">{t(guide.error)} <button className="secondary" onClick={guide.refresh}>{t('common:retry')}</button></p>}
      {guide.notice && <p role="status">{t(guide.notice)}</p>}
      {detail ? <div className="library-detail">
        <p>{selectedChannel ? channelLabel(selectedChannel) : timer?.channelName}</p>
        {detail.startIso && <p>{guide.formats.date.format(new Date(detail.startIso))} · {programTime(guide, detail)}</p>}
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
      </div> : guide.timersOpen ? <>
        <button className="secondary" onClick={guide.refresh}>{t('library:guideRefresh')}</button>
        {guide.loading ? <p role="status">{t('library:loading')}</p> : !guide.error && <ul className="library-movies">
          {guide.timers.map(row => <li key={String(row.series) + row.id}><button onClick={() => { setConfirm(false); guide.chooseTimer(row); }}>
            <span dir="auto">{row.title}</span><span>{[row.series ? t('library:seriesTimer') : row.status, row.channelName,
              row.startIso && guide.formats.date.format(new Date(row.startIso)), programTime(guide, row)].filter(Boolean).join(' · ')}</span>
          </button></li>)}
          {!guide.timers.length && <li>{t('library:noRecordingTimers')}</li>}
        </ul>}
      </> : <>
        <nav className="library-nav">
          <button className="secondary" onClick={() => guide.move(-1)}>{t(channel ? 'library:guidePreviousDay' : 'library:guideEarlier')}</button>
          <button className="secondary" onClick={guide.now}>{t('library:guideNow')}</button>
          <button className="secondary" onClick={() => guide.move(1)}>{t(channel ? 'library:guideNextDay' : 'library:guideLater')}</button>
          <button className="secondary" onClick={guide.refresh}>{t('library:guideRefresh')}</button>
          {channel && <button className="primary" onClick={() => watch(channel)}>{t('library:watchChannel')}</button>}
          <button className="secondary" onClick={() => guide.setTimersOpen(true)}>{t('library:recordingTimers')}</button>
        </nav>
        <h2>{guide.formats.date.format(new Date(guide.startIso))}{channel && ' · ' + t('library:channelSchedule')}</h2>
        {guide.loading && <p role="status">{t('library:loading')}</p>}
        {(!guide.loading && !guide.error || guide.channels.length > 0) && (channel
          ? <ul className="library-movies">{guide.byChannel.get(channel.id)?.map(row => <li key={row.id}><button onClick={() => guide.chooseProgram(row)}>
            <span dir="auto">{row.title}</span><span>{programTime(guide, row)}</span></button></li>) ?? (!guide.loading && !guide.error && <li>{t('library:noGuidePrograms')}</li>)}</ul>
          : <ProgramGrid guide={guide} />)}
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

function ProgramGrid({ guide }: { guide: LiveGuide }) {
  const t = useMessages();
  if (!guide.channels.length) return <p>{t('library:noLiveChannels')}</p>;
  const start = Date.parse(guide.startIso), end = Date.parse(guide.endIso);
  const now = 100 * (guide.clock - start) / (end - start);
  return <div className="live-scroll"><div className="live-grid">
    <div aria-hidden="true" /><div className="live-axis">{Array.from({ length: 6 }, (_, index) =>
      <time key={index}>{guide.formats.time.format(new Date(Date.parse(guide.startIso) + index * 1800_000))}</time>)}</div>
    {guide.channels.map(channel => {
      const placements = positionPrograms(guide.byChannel.get(channel.id) ?? [], guide.startIso, guide.endIso);
      return <div className="live-row" key={channel.id}>
        <button className="live-channel" onClick={() => guide.setChannel(channel)}>{channelLabel(channel)}</button>
        <div className="live-programs" style={{ minHeight: (1 + Math.max(0, ...placements.map(item => item.lane))) * 3.25 + 'rem' }}>
          {!guide.loading && !guide.error && !placements.length && <span>{t('library:noGuidePrograms')}</span>}
          {placements.map(({ program, lane, left, width }) => <button key={program.id}
            title={program.title + ' · ' + programTime(guide, program)} onClick={() => guide.chooseProgram(program)}
            style={{ insetInlineStart: left + '%', top: lane * 3.25 + 'rem', width: width + '%' }}>
            <b dir="auto">{program.title}</b><small>{programTime(guide, program)}</small>
          </button>)}
          {now >= 0 && now < 100 && <i className="live-now" aria-hidden="true" style={{ insetInlineStart: now + '%' }} />}
        </div>
      </div>;
    })}
  </div></div>;
}
