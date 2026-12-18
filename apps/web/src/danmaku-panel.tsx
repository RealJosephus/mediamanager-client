import { pluginLabel } from '@mediamanager/i18n';
import { useClosePlayerPanel, usePlayerAction } from './player-panels';
import { automaticCommentMatch, commentMaskMode, commentWrites, danmakuError as errorKey } from '@mediamanager/app-state/danmaku';
import { usePlaybackPluginRevision } from './playback-plugin-events';
import { i18n, type MessageKey } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { RegisteredPluginStatus } from '@mediamanager/host-core';
import { pluginInputValues, restoreSchemaValues, type DanmakuComment, type DanmakuFingerprint,
  type DanmakuMatch, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { openPluginWorker } from './library-source';
import type { LibraryHost } from './library-host-port';
import { PluginFields, type PluginFieldValues } from './plugin-fields';
import { Icon } from './icon';
import { ChoiceMenu, PlaybackOptions, SettingSwitch } from './selection-controls';
import { DanmakuLayer } from './video-mask-controls';
import { DanmakuHeatmap } from './danmaku-heatmap';
import type { CommentClock } from './danmaku-layout';
import { useDanmakuPreference } from './danmaku-preference';
import type { PreferenceStore } from '@mediamanager/app-state/preferences';
import type { LevelController } from '@mediamanager/app-state/playback-levels';
import type { MaskFrameSource } from './video-mask-plan';
import { CommentAlert, DanmakuDelay, DanmakuFile, DanmakuFilters, initialDanmakuSettings, type DanmakuSettings } from './danmaku-filters';

type ClockSample = { time: number; paused: boolean; ended: boolean; buffering?: boolean };
interface PlaybackComments {
  stage: RefObject<HTMLElement | null>;
  maskSource?: MaskFrameSource;
  fingerprint: DanmakuFingerprint;
  clock: ClockSample | (() => ClockSample | undefined);
  levels?: LevelController;
  host?: LibraryHost;
  preferences?: PreferenceStore;
  scope?: string;
  media?: File;
  sidecars?: readonly File[];
  readLocalSidecar?(): Promise<string | null>;
  readSidecar?(): Promise<string | null>;
  readFingerprint?(): Promise<Pick<DanmakuFingerprint, 'prefixMd5' | 'fileSizeBytes'>>;
}

type ErrorSource = 'online' | 'file' | 'panel';

interface CurrentSelection {
  pluginId?: string;
  settings: DanmakuSettings;
  timeline?: readonly DanmakuComment[];
  match?: DanmakuMatch;
  file?: File;
}

function DanmakuSession({ stage, maskSource, fingerprint, clock, levels, host, scope = 'local', media, sidecars, readLocalSidecar,
  readSidecar, readFingerprint, selection }: PlaybackComments & { selection: RefObject<CurrentSelection> }) {
  const t = useMessages(), client = useRef<ReturnType<typeof openPluginWorker>>(null);
  const closePanel = useClosePlayerPanel(), group = useId();
  const [choosing, setChoosing] = useState(false), [automaticError, setAutomaticError] = useState<MessageKey>();
  const [plugins, setPlugins] = useState<RegisteredPluginStatus[]>([]), [plugin, setPlugin] = useState<RegisteredPluginStatus>();
  const [writes] = useState(commentWrites);
  const [saveError, setSaveError] = useState(false);
  const [page, setPage] = useState(0);
  const [values, setValues] = useState<PluginFieldValues>({});
  const [query, setQuery] = useState(fingerprint.title), [matches, setMatches] = useState<readonly DanmakuMatch[]>();
  const [episode, setEpisode] = useState(fingerprint.episodeNumber?.toString() ?? '');
  const [selected, setSelected] = useState<string>(), [comments, setComments] = useState<readonly DanmakuComment[]>();
  const [settings, setSettings] = useState(selection.current.settings);
  const [busy, setBusy] = useState(true), [error, setError] = useState<{ source: ErrorSource; message: MessageKey }>();
  const [rendererFailed, setRendererFailed] = useState(false);
  const locked = useRef(true);
  const sample = typeof clock === 'function' ? undefined : clock;
  const anchor = useRef({ sample, received: performance.now(), advancing: false });
  if (sample && sample !== anchor.current.sample) {
    const delta = sample.time - (anchor.current.sample?.time ?? sample.time);
    anchor.current = { sample, received: performance.now(), advancing: !sample.paused && !sample.ended && !sample.buffering && delta > 0 && delta < 1 };
  }
  function readClock(): CommentClock {
    const rate = levels?.read().rate ?? 1;
    const state = typeof clock === 'function' ? clock() : clock;
    if (!state) return { time: 0, paused: true, rate };
    const paused = state.paused || state.ended || !!state.buffering;
    const { received, advancing } = anchor.current;
    // Native hosts publish samples every 200–250 ms. Never extrapolate past one polling interval.
    const elapsed = sample && advancing && !paused ? Math.min(performance.now() - received, 250) / 1000 : 0;
    const controlsVisible = !!stage.current && !stage.current.matches('.inactive, [data-controls-locked]');
    return { time: state.time + elapsed * rate, paused, rate, maskMode: commentMaskMode(settings, controlsVisible) };
  }

  async function activate(worker: ReturnType<typeof openPluginWorker>, next: RegisteredPluginStatus) {
    await writes.flush();
    if (client.current !== worker) return;
    const saved = await worker.call('activateDanmaku', next.id, scope);
    if (client.current !== worker) return;
    const fields = restoreSchemaValues(next.manifest.uiSchema, saved);
    setSaveError(false); setPlugin(next); setValues(fields); setComments(undefined); setMatches(undefined); setSelected(undefined);
    setPage(0); setChoosing(false); setAutomaticError(undefined);
    if (selection.current.pluginId !== next.id) {
      const previous = await worker.call('commentSettings').catch(() => {
        if (client.current === worker) setSaveError(true);
        return initialDanmakuSettings;
      });
      if (client.current !== worker) return;
      selection.current = { pluginId: next.id, settings: previous };
    }
    const { settings, timeline, match } = selection.current;
    setSettings(settings); setRendererFailed(false);
    if (timeline) {
      const visible = await worker.call('filterDanmaku', settings.rules, timeline);
      if (client.current !== worker) return;
      setComments(visible);
      if (match) { setMatches([match]); setSelected(match.id); }
      return;
    }
    if (sidecars && sidecars.length > 1) return;
    const local = sidecars?.[0] ?? await readLocalSidecar?.().catch(() => null);
    if (client.current !== worker) return;
    if (local != null) return load(worker, undefined, local);
    if (readSidecar) {
      try {
        const xml = await readSidecar();
        if (client.current !== worker) return;
        if (xml) { await load(worker, undefined, xml); return; }
      } catch { /* An optional server companion may not exist for this episode. */ }
    }
    if (client.current !== worker) return;
    await matchAutomatically(worker, pluginInputValues(next.manifest.uiSchema, fields));
  }

  useLayoutEffect(() => {
    let worker: ReturnType<typeof openPluginWorker>;
    try { worker = openPluginWorker(host); }
    catch { setBusy(false); setError({ source: 'panel', message: 'danmaku:unavailable' }); return; }
    client.current = worker;
    async function initialize() {
      const available = await worker.call('listDanmakuPlugins');
      if (client.current !== worker) return;
      setPlugins(available);
      const next = available.find(p => p.id === selection.current.pluginId) ?? available[0];
      if (next) await activate(worker, next);
      else setError({ source: 'panel', message: 'danmaku:unavailable' });
    }
    void initialize().catch(reason => { if (client.current === worker) setAutomaticError(errorKey(reason)); }).finally(() => {
      if (client.current === worker) { locked.current = false; setBusy(false); }
    });
    return () => { client.current = null; void writes.flush().then(worker.close); };
  }, [host, scope]);

  function run(action: (worker: ReturnType<typeof openPluginWorker>) => Promise<void>, source: ErrorSource = 'panel') {
    const worker = client.current;
    if (!worker || locked.current) return;
    locked.current = true;
    setBusy(true); setError(undefined); setAutomaticError(undefined);
    void action(worker).catch(reason => { if (client.current === worker) setError({ source, message: errorKey(reason) }); }).finally(() => {
      if (client.current === worker) { locked.current = false; setBusy(false); }
    });
  }

  const schema = plugin?.manifest.uiSchema;
  const serviceValues = () => pluginInputValues(schema, values);
  async function load(worker: ReturnType<typeof openPluginWorker>, match?: DanmakuMatch, xml?: File | string,
    fields: SourcePluginFieldValues = match ? serviceValues() : {}) {
    const fp = typeof xml === 'string' ? { ...fingerprint, sidecarXmlText: xml } : fingerprint;
    const { timeline, visible } = await worker.call('loadDanmaku', fp, fields, selection.current.settings.rules,
      match, typeof xml === 'string' ? undefined : xml);
    if (client.current !== worker) return;
    selection.current.timeline = timeline;
    selection.current.match = match;
    selection.current.file = typeof xml === 'string' ? undefined : xml;
    setComments(visible); setSelected(match?.id); setRendererFailed(false);
  }
  async function lookup(worker: ReturnType<typeof openPluginWorker>, method: 'match' | 'search',
    fields: SourcePluginFieldValues, automatic: boolean) {
    setMatches(undefined); setSelected(undefined);
    const fp = automatic ? fingerprint : { ...fingerprint, title: query.trim(), episodeNumber: episode ? Number(episode) : undefined };
    // A native stream can use its address as the fallback title. Never send that address to a comment service.
    if (/^[a-z][\w+.-]*:\/\//i.test(fp.title.trim())) throw Error('query');
    const info = method === 'match' ? await readFingerprint?.().catch(() => undefined) : undefined;
    if (worker !== client.current) return;
    const result = await worker.call('findDanmaku', { ...fp, ...info }, fields, method, method === 'match' ? media : undefined);
    if (worker !== client.current) return;
    setPage(0); setMatches(result.matches);
    const match = automaticCommentMatch(result);
    if (match) await load(worker, match, undefined, fields);
    else if (automatic && result.matches.length) setChoosing(true);
  }
  async function matchAutomatically(worker: ReturnType<typeof openPluginWorker>, fields: SourcePluginFieldValues) {
    try { await lookup(worker, 'match', fields, true); }
    catch (reason) { if (client.current === worker) setAutomaticError(errorKey(reason)); }
  }
  function find(method: 'search' | 'match') {
    run(worker => lookup(worker, method, serviceValues(), false), 'online');
  }
  function changeQuery() {
    setMatches(undefined); setSelected(undefined);
    if (error?.source === 'online') setError(undefined);
  }
  function updateSettings(next: DanmakuSettings) {
    const update = () => {
      selection.current.settings = next;
      setSettings(next);
      const worker = client.current;
      if (worker) writes.save(next, data => worker.call('saveCommentSettings', data),
        ok => { if (worker === client.current) setSaveError(!ok); });
    };
    if (next.rules === settings.rules || !comments) { update(); return; }
    run(async worker => {
      const filtered = await worker.call('filterDanmaku', next.rules);
      if (worker === client.current) { setComments(filtered); update(); }
    });
  }

  const choices = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const section = choices.current?.closest<HTMLElement>('[data-group]');
    if (section) section.scrollTop = 0;
  }, [choosing, page]);
  // The drawer stays mounted while closed. Pending choices never open it or take focus during playback.
  if (choosing && matches?.length) return <section ref={choices} className="danmaku-matches" aria-label={t('danmaku:chooseMatch')}>
    <header>
      <strong>{t('danmaku:chooseMatch')}</strong>
      <button type="button" onClick={() => { setChoosing(false); setMatches(undefined); closePanel?.(); }}>
        {t('danmaku:noneOfThese')}
      </button>
    </header>
    {matches.slice(page, page + 12).map(match => <button key={match.id} type="button" disabled={busy}
      onClick={() => { setChoosing(false); closePanel?.(); run(worker => load(worker, match)); }}>
      <bdi>{match.label}</bdi><Icon name="chevron-right" size={16} />
    </button>)}
    {!!page && <button type="button" onClick={() => setPage(page - 12)}>{t('danmaku:previousMatches')}</button>}
    {page + 12 < matches.length && <button type="button" onClick={() => setPage(page + 12)}>{t('danmaku:moreMatches')}</button>}
  </section>;
  const { file, match } = selection.current;
  const files = sidecars && sidecars.length > 1 ? file && !sidecars.includes(file) ? [...sidecars, file] : sidecars : undefined;
  const sourceLabel = match?.label ?? (files ? undefined : file?.name);
  return <>
    {busy ? <p role="status">{t('danmaku:loading')}</p>
      : comments && <div className="danmaku-status" role="status">
        {sourceLabel && <bdi title={sourceLabel}>{sourceLabel}</bdi>}
        <span>{t('danmaku:loaded', { count: comments.length })}</span>
      </div>}
    {automaticError && <div className="danmaku-status">
      <p role="status">{t(automaticError)}</p>
      {plugin && automaticError === 'danmaku:failed' && <button type="button" className="secondary" disabled={busy}
        onClick={() => run(worker => matchAutomatically(worker, serviceValues()))}>{t('common:retry')}</button>}
    </div>}
    {!busy && matches?.length === 0 && <p role="status">{t('danmaku:noMatches')}</p>}
    {plugins.length > 1 && <ChoiceMenu label={t('danmaku:provider')} value={plugin?.id} disabled={busy}
      choices={plugins.map(p => ({ value: p.id, label: pluginLabel(p.manifest) }))}
      onChange={id => { const next = plugins.find(p => p.id === id); if (next) run(worker => activate(worker, next)); }} />}
    {plugin && <>
      <DanmakuFile label={t('danmaku:openXml')} accept=".xml,application/xml,text/xml" busy={busy}
        onSelect={file => run(worker => load(worker, undefined, file), 'file')} />
      {files && <ChoiceMenu label={t('danmaku:commentFile')} value={file ? files.indexOf(file) : undefined} disabled={busy}
        choices={files.map((file, i) => ({ value: i, label: file.name }))}
        onChange={i => run(worker => load(worker, undefined, files[i]), 'file')} />}
      {readSidecar && <button type="button" className="secondary" disabled={busy} onClick={() => run(async worker => {
        const xml = await readSidecar();
        if (worker !== client.current) return;
        if (!xml) throw new Error('xml');
        await load(worker, undefined, xml);
      }, 'file')}>{t('danmaku:sidecar')}</button>}
      {error?.source === 'file' && <CommentAlert>{t(error.message)}</CommentAlert>}
      <DanmakuDelay key={plugin.id} settings={settings} busy={busy} onChange={updateSettings} />
      <PlaybackOptions name={group} label={t('danmaku:online')}>
        <form className="danmaku-form" onSubmit={event => {
          event.preventDefault();
          const submitter = (event.nativeEvent as SubmitEvent).submitter;
          find(submitter?.getAttribute('value') === 'match' ? 'match' : 'search');
        }}>
          {schema && <PluginFields key={plugin.id} scope={plugin.id + '/' + scope} schema={schema} locale={i18n.resolvedLanguage ?? i18n.language}
            values={values} busy={busy} change={(id, value) => {
              changeQuery(); setValues(prev => ({ ...prev, [id]: value }));
            }} />}
          <div className="danmaku-query">
            <label>{t('danmaku:searchTitle')}<input required value={query} disabled={busy}
              onChange={event => { setQuery(event.target.value); changeQuery(); }} /></label>
            <label>{t('danmaku:episode')}<input type="number" min="1" step="1" value={episode} disabled={busy}
              onChange={event => { setEpisode(event.target.value); changeQuery(); }} /></label>
          </div>
          <div className="danmaku-actions">
            <button type="submit" className="primary" disabled={busy}>{t('danmaku:search')}</button>
            <button type="submit" value="match" className="secondary" disabled={busy}>{t(media || readFingerprint ? 'danmaku:match' : 'danmaku:matchDetails')}</button>
          </div>
        </form>
        {error?.source === 'online' && <CommentAlert>{t(error.message)}</CommentAlert>}
        {!!matches?.length && <ChoiceMenu label={t('danmaku:chooseMatch')} value={selected} disabled={busy}
          choices={matches.slice(page, page + 12).map(row => ({ value: row.id, label: row.label }))}
          onChange={id => { const match = matches.find(row => row.id === id); if (match) run(worker => load(worker, match), 'online'); }} />}
        {page > 0 && !!matches?.length && <button className="secondary" disabled={busy}
          onClick={() => setPage(page - 12)}>{t('danmaku:previousMatches')}</button>}
        {matches && page + 12 < matches.length && <button className="secondary" disabled={busy}
          onClick={() => setPage(page + 12)}>{t('danmaku:moreMatches')}</button>}
      </PlaybackOptions>
      {saveError && <p role="alert">{t('danmaku:saveFailed')}</p>}
    </>}
    {error?.source === 'panel' && <CommentAlert>{t(error.message)}</CommentAlert>}
    {rendererFailed && <p role="alert">{t('danmaku:rendererError')}</p>}
    {plugin && <DanmakuFilters key={plugin.id} group={group} settings={settings} busy={busy} onChange={updateSettings} />}
    {!!comments?.length && stage.current && <DanmakuHeatmap stage={stage.current} comments={comments}
      duration={fingerprint.durationSeconds ?? 0} offset={settings.offset} />}
    {!!comments?.length && stage.current && client.current && !rendererFailed &&
      <DanmakuLayer stage={stage.current} comments={comments} readClock={readClock} settings={settings} busy={busy} onChange={updateSettings}
        onError={() => setRendererFailed(true)} source={maskSource} worker={client.current} scope={scope} />}
  </>;
}

export function DanmakuPanel(props: PlaybackComments) {
  const { title, fileName, seasonNumber, episodeNumber } = props.fingerprint;
  return useDanmakuPanel(JSON.stringify([props.scope, title, fileName, seasonNumber, episodeNumber]), props);
}

// A server can reopen the decoder to switch audio or quality. Keep the chosen timeline
// with the viewing session, while workers and renderers still follow the active player.
export function useDanmakuPanel(session: string | undefined, props?: PlaybackComments) {
  const revision = usePlaybackPluginRevision('danmaku', 'video-mask');
  const key = JSON.stringify([session, revision]);
  const selection = useMemo<RefObject<CurrentSelection>>(() => ({ current: { settings: initialDanmakuSettings } }), [key]);
  return props && <ScopedComments key={key} {...props} selection={selection} />;
}

function ScopedComments(props: PlaybackComments & { selection: RefObject<CurrentSelection> }) {
  const t = useMessages(), setting = useDanmakuPreference(props.preferences, props.host);
  const enabled = setting.value === 'true';
  const setEnabled = (value: boolean) => setting.update(value ? 'true' : 'false');
  usePlayerAction('d', () => setEnabled(!enabled));
  return <div className="danmaku-panel">
    <SettingSwitch label={t('danmaku:enable')} checked={enabled} onChange={setEnabled}
      description={enabled ? undefined : t('danmaku:autoMatchHint')} />
    {setting.failed && <p role="status">{t('common:preferenceError')}</p>}
    {setting.loaded && enabled && <DanmakuSession {...props} />}
  </div>;
}
