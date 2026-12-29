import { subtitleRows } from './subtitle-rows';
import { useClosePlayerPanel, usePlayerAction } from './player-panels';
import { automaticCommentMatch, commentMaskMode, commentWrites, danmakuError as errorKey } from '@mediamanager/app-state/danmaku';
import { usePlaybackPluginRevision } from './playback-plugin-events';
import { i18n, pluginLabel, type MessageKey } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { RegisteredPluginStatus } from '@mediamanager/host-core';
import { pluginInputValues, restoreSchemaValues, type DanmakuComment, type DanmakuFingerprint,
  type DanmakuMatch, type SourcePluginFieldValues } from '@mediamanager/plugin-sdk';
import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { openPluginWorker } from './library-source';
import type { LibraryHost } from './library-host-port';
import { PluginFields, type PluginFieldValues } from './plugin-fields';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import { ChoiceMenu, moveMenuFocus, PlaybackOptions, revealPlayerSection, SettingSwitch } from './selection-controls';
import { DanmakuLayer } from './video-mask-controls';
import { DanmakuHeatmap } from './danmaku-heatmap';
import type { CommentClock } from './danmaku-layout';
import { useDanmakuPreference } from './danmaku-preference';
import type { PreferenceStore } from '@mediamanager/app-state/preferences';
import type { LevelController } from '@mediamanager/app-state/playback-levels';
import type { MaskFrameSource } from './video-mask-plan';
import { CommentFeedback, DanmakuDelay, DanmakuFile, DanmakuFilters, initialDanmakuSettings, type DanmakuSettings } from './danmaku-filters';

type ClockSample = { time: number; paused: boolean; ended: boolean; buffering?: boolean; subtitleRows?: number };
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
  serverFiles?: readonly { id: string; name: string }[];
  readSidecar?(reference?: string): Promise<string | null>;
  readFingerprint?(): Promise<Pick<DanmakuFingerprint, 'prefixMd5' | 'fileSizeBytes'>>;
}

type CommentRequest = { source: 'online' | 'file' | 'panel' | 'retry' | 'match'; id?: string };
type CommentPlugin = RegisteredPluginStatus & { canFindMatches: boolean };
type CommentError = CommentRequest & { message: MessageKey };
const pageSize = 12;

function DanmakuMatches({ list, page, matches, selected, request, error, dismiss, choose, changePage }: {
  list: RefObject<HTMLElement | null>; page: number; matches: readonly DanmakuMatch[]; selected?: string;
  request?: CommentRequest; error?: CommentError; dismiss?(): void;
  choose(match: DanmakuMatch, button: HTMLButtonElement): void; changePage(page: number, button: HTMLButtonElement): void;
}) {
  const t = useMessages(), alert = useId();
  return <section ref={list} className="danmaku-matches" aria-label={t('danmaku:chooseMatch')}
    aria-busy={!!request} onKeyDown={moveMenuFocus}>
    <header>
      <strong>{t('danmaku:chooseMatch')}</strong>
      {dismiss && <IconButton icon="close" label={t('danmaku:noneOfThese')} disabled={!!request} onClick={dismiss} />}
    </header>
    {matches.slice(page, page + pageSize).map(match => {
      const current = selected === match.id, loading = request?.id === match.id, failed = error?.id === match.id;
      return <Fragment key={match.id}>
        <button type="button" className="anchored-popover-item" data-match="" aria-current={current || undefined}
          aria-disabled={!!request} aria-busy={loading} aria-describedby={failed ? alert : undefined}
          onClick={event => { if (!request) choose(match, event.currentTarget); }}>
          <bdi>{match.label}</bdi>
          <Icon name={failed || loading ? 'reload' : current ? 'check' : 'chevron-right'} size={16} />
        </button>
        {loading && <p role="status">{t('danmaku:loading')}</p>}
        {failed && <CommentFeedback id={alert}>{t(error.message)}</CommentFeedback>}
      </Fragment>;
    })}
    {page > 0 && <button className="anchored-popover-item" type="button" disabled={!!request}
      onClick={event => changePage(page - pageSize, event.currentTarget)}>{t('danmaku:previousMatches')}</button>}
    {page + pageSize < matches.length && <button className="anchored-popover-item" type="button" disabled={!!request}
      onClick={event => changePage(page + pageSize, event.currentTarget)}>{t('danmaku:moreMatches')}</button>}
  </section>;
}

interface CurrentSelection {
  requested?: boolean;
  serverFile?: string;
  pluginId?: string;
  settings: DanmakuSettings;
  timeline?: readonly DanmakuComment[];
  match?: DanmakuMatch;
  file?: File;
}

function DanmakuSession({ stage, maskSource, fingerprint, clock, levels, host, scope = 'local', media, sidecars, readLocalSidecar,
  readSidecar, serverFiles, readFingerprint, selection }: PlaybackComments & { selection: RefObject<CurrentSelection> }) {
  const t = useMessages(), client = useRef<ReturnType<typeof openPluginWorker>>(null);
  const closePanel = useClosePlayerPanel(), group = useId();
  const [choosing, setChoosing] = useState(false), [automaticStatus, setAutomaticStatus] = useState<MessageKey>();
  const [plugins, setPlugins] = useState<CommentPlugin[]>([]), [plugin, setPlugin] = useState<CommentPlugin>();
  const [writes] = useState(commentWrites);
  const [saveError, setSaveError] = useState(false);
  const [page, setPage] = useState(0);
  const [values, setValues] = useState<PluginFieldValues>({});
  const [query, setQuery] = useState(fingerprint.title), [matches, setMatches] = useState<readonly DanmakuMatch[]>();
  const [episode, setEpisode] = useState(fingerprint.episodeNumber?.toString() ?? '');
  const [selected, setSelected] = useState<string>(), [comments, setComments] = useState<readonly DanmakuComment[]>();
  const [settings, setSettings] = useState(selection.current.settings);
  const [request, setRequest] = useState<CommentRequest | undefined>({ source: 'panel' });
  const [error, setError] = useState<CommentError>();
  const busy = !!request;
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
    const rows = state.subtitleRows ?? (stage.current && subtitleRows.get(stage.current));
    return { time: state.time + elapsed * rate, paused, rate, maskMode: commentMaskMode(settings, controlsVisible),
      subtitleRows: rows || 0 };
  }

  async function activate(worker: ReturnType<typeof openPluginWorker>, next: CommentPlugin, resume = false) {
    await writes.flush();
    if (client.current !== worker) return;
    const saved = await worker.call(resume ? 'resumeDanmaku' : 'activateDanmaku', next.id, scope);
    if (client.current !== worker) return;
    const fields = restoreSchemaValues(next.manifest.uiSchema, saved);
    setSaveError(false); setPlugin(next); setValues(fields); setComments(undefined); setMatches(undefined); setSelected(undefined);
    setPage(0); setChoosing(false); setAutomaticStatus(undefined);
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
    if (sidecars && sidecars.length > 1 || serverFiles && serverFiles.length > 1) return;
    const local = sidecars?.[0] ?? await readLocalSidecar?.().catch(() => null);
    if (client.current !== worker) return;
    if (local != null) return load(worker, undefined, local);
    if (readSidecar) {
      try {
        const xml = await readSidecar(serverFiles?.[0]?.id);
        if (client.current !== worker) return;
        if (xml) { await load(worker, undefined, xml, {}, serverFiles?.[0]?.id); return; }
      } catch { /* An optional server companion may not exist for this episode. */ }
    }
    if (client.current !== worker) return;
    await matchAutomatically(worker, pluginInputValues(next.manifest.uiSchema, fields), next.canFindMatches);
  }

  useLayoutEffect(() => {
    let worker: ReturnType<typeof openPluginWorker>;
    try { worker = openPluginWorker(host); }
    catch { setRequest(undefined); setError({ source: 'panel', message: 'danmaku:unavailable' }); return; }
    client.current = worker;
    async function initialize() {
      const available = await worker.call('listDanmakuPlugins');
      if (client.current !== worker) return;
      setPlugins(available);
      const select = selection.current.requested && available.length === 1;
      selection.current.requested = false;
      // The preference to show comments survives a plugin reset. Never grant
      // network access to a new provider on a decoder restart or the next file.
      const enabled = available.filter(p => p.enabled && (!selection.current.pluginId || p.id === selection.current.pluginId));
      const next = select ? available[0] : enabled.length === 1 ? enabled[0] : undefined;
      if (next) await activate(worker, next, !select);
      else if (!available.length) setError({ source: 'panel', message: 'danmaku:unavailable' });
    }
    void initialize().catch(reason => { if (client.current === worker) setAutomaticStatus(errorKey(reason)); }).finally(() => {
      if (client.current === worker) { locked.current = false; setRequest(undefined); }
    });
    return () => { client.current = null; void writes.flush().then(worker.close); };
  }, [host, scope]);

  function run(action: (worker: ReturnType<typeof openPluginWorker>) => Promise<void>, source: CommentRequest['source'] = 'panel', id?: string) {
    const worker = client.current;
    if (!worker || locked.current) return;
    locked.current = true;
    setRequest({ source, id }); setError(undefined); setAutomaticStatus(undefined);
    void action(worker).catch(reason => { if (client.current === worker) setError({ source, id, message: errorKey(reason) }); }).finally(() => {
      if (client.current === worker) { locked.current = false; setRequest(undefined); }
    });
  }

  const schema = plugin?.manifest.uiSchema;
  const serviceValues = () => pluginInputValues(schema, values);
  async function load(worker: ReturnType<typeof openPluginWorker>, match?: DanmakuMatch, xml?: File | string,
    fields: SourcePluginFieldValues = match ? serviceValues() : {}, serverFile?: string, direct?: DanmakuFingerprint) {
    const fp = typeof xml === 'string' ? { ...fingerprint, sidecarXmlText: xml } : direct ?? fingerprint;
    const { timeline, visible } = await worker.call('loadDanmaku', fp, fields, selection.current.settings.rules,
      match, typeof xml === 'string' ? undefined : xml, direct ? media : undefined);
    if (client.current !== worker) return;
    selection.current.timeline = timeline;
    selection.current.match = match;
    selection.current.file = typeof xml === 'string' ? undefined : xml;
    selection.current.serverFile = serverFile;
    setComments(visible); setSelected(match?.id); setRendererFailed(false);
  }
  async function lookup(worker: ReturnType<typeof openPluginWorker>, method: 'match' | 'search',
    fields: SourcePluginFieldValues, automatic: boolean, canFindMatches = plugin?.canFindMatches) {
    setMatches(undefined); setSelected(undefined);
    const fp = automatic ? fingerprint : { ...fingerprint, title: query.trim(), episodeNumber: episode ? Number(episode) : undefined };
    // A native stream can use its address as the fallback title. Never send that address to a comment service.
    if (/^[a-z][\w+.-]*:\/\//i.test(fp.title.trim())) throw Error('query');
    const info = method === 'match' ? await readFingerprint?.().catch(() => undefined) : undefined;
    if (worker !== client.current) return;
    if (!canFindMatches) return load(worker, undefined, undefined, fields, undefined, { ...fp, ...info });
    const result = await worker.call('findDanmaku', { ...fp, ...info }, fields, method, method === 'match' ? media : undefined);
    if (worker !== client.current) return;
    if (automatic && !result.matches.length) {
      setAutomaticStatus('danmaku:noMatches');
      return;
    }
    setPage(0); setMatches(result.matches);
    const match = automaticCommentMatch(result);
    if (match) await load(worker, match, undefined, fields);
    else if (automatic && result.matches.length) setChoosing(true);
  }
  async function matchAutomatically(worker: ReturnType<typeof openPluginWorker>, fields: SourcePluginFieldValues,
    canFindMatches = plugin?.canFindMatches) {
    try { await lookup(worker, 'match', fields, true, canFindMatches); }
    catch (reason) { if (client.current === worker) setAutomaticStatus(errorKey(reason)); }
  }
  function changeQuery() {
    setMatches(undefined); setSelected(undefined);
    if (error?.source === 'online' || error?.source === 'match') setError(undefined);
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

  const choices = useRef<HTMLElement>(null), status = useRef<HTMLDivElement>(null);
  const follow = useRef<HTMLButtonElement>(null);
  function followResults(button: HTMLButtonElement) {
    button.focus({ preventScroll: true });
    follow.current = button;
  }
  useLayoutEffect(() => {
    const origin = follow.current;
    if (!origin || busy) return;
    follow.current = null;
    // The drawer stays mounted during playback. Only follow a request the viewer is still using.
    if (error || matches?.length === 0 || document.activeElement !== origin && document.activeElement !== document.body) return;
    const list = choices.current;
    const target = list?.querySelector<HTMLElement>('[data-match]') ?? status.current;
    if (!target?.getClientRects().length || !target.closest('[data-player-drawer=open]')) return;
    revealPlayerSection(list ?? target, list ? 'start' : 'nearest');
    if (list || !origin.isConnected) target.focus({ preventScroll: true });
  }, [busy, page, matches, error]);

  const results = matches?.length ? <DanmakuMatches list={choices} page={page} matches={matches} selected={selected}
    request={request} error={error} dismiss={choosing ? () => { setChoosing(false); setMatches(undefined); closePanel?.(); } : undefined}
    changePage={(next, button) => { followResults(button); setPage(next); }}
    choose={(match, button) => {
      button.focus({ preventScroll: true });
      run(async worker => {
        await load(worker, match);
        if (!choosing || worker !== client.current) return;
        setChoosing(false);
        if (button.getClientRects().length && button.closest('[data-player-drawer=open]')) closePanel?.();
      }, 'match', match.id);
    }} /> : null;
  if (choosing && results) return results;
  const { file, match } = selection.current;
  const files = sidecars && sidecars.length > 1 ? file && !sidecars.includes(file) ? [...sidecars, file] : sidecars : undefined;
  const sourceLabel = match?.label ?? serverFiles?.find(entry => entry.id === selection.current.serverFile)?.name
    ?? (files ? undefined : file?.name);
  function loadServerFile(reference?: string) {
    run(async worker => {
      const xml = await readSidecar?.(reference);
      if (worker !== client.current) return;
      if (!xml) throw new Error('xml');
      await load(worker, undefined, xml, {}, reference);
    }, 'file');
  }
  return <>
    <div ref={status} className="danmaku-status" tabIndex={-1}>
      {request && request.source !== 'match' && request.source !== 'online' ? <p role="status">{t('danmaku:loading')}</p>
        : automaticStatus ? <p role="status">{t(automaticStatus)}</p>
        : comments && <div role="status">
          {sourceLabel && <bdi title={sourceLabel}>{sourceLabel}</bdi>}
          <span>{t('danmaku:loaded', { count: comments.length })}</span>
        </div>}
      {plugin && (automaticStatus === 'danmaku:failed' || request?.source === 'retry') &&
        <button type="button" className="secondary" aria-disabled={busy} onClick={event => {
          if (busy) return;
          followResults(event.currentTarget);
          run(worker => matchAutomatically(worker, serviceValues()), 'retry');
        }}>{t('common:retry')}</button>}
    </div>
    {(plugins.length > 1 || plugins.length === 1 && !plugin) && <ChoiceMenu label={t('danmaku:provider')} value={plugin?.id} disabled={busy}
      choices={plugins.map(p => ({ value: p.id, label: pluginLabel(p.manifest) }))}
      onChange={id => { const next = plugins.find(p => p.id === id); if (next) run(worker => activate(worker, next)); }} />}
    {plugin && <>
      <DanmakuFile label={t('danmaku:openXml')} accept=".xml,application/xml,text/xml" busy={busy}
        onSelect={file => run(worker => load(worker, undefined, file), 'file')} />
      {files && <ChoiceMenu label={t('danmaku:commentFile')} value={file ? files.indexOf(file) : undefined} disabled={busy}
        choices={files.map((file, i) => ({ value: i, label: file.name }))}
        onChange={i => run(worker => load(worker, undefined, files[i]), 'file')} />}
      {readSidecar && (serverFiles && serverFiles.length > 1
        ? <ChoiceMenu<string> label={t('danmaku:commentFile')} value={selection.current.serverFile} disabled={busy}
          choices={serverFiles.map(entry => ({ value: entry.id, label: entry.name }))} onChange={loadServerFile} />
        : <button type="button" className="secondary" disabled={busy}
          onClick={() => loadServerFile(serverFiles?.[0]?.id)}>{t('danmaku:sidecar')}</button>)}
      {error?.source === 'file' && <CommentFeedback>{t(error.message)}</CommentFeedback>}
      <DanmakuDelay key={plugin.id} settings={settings} busy={busy} onChange={updateSettings} />
      <PlaybackOptions name={group} label={t('danmaku:online')}>
        <form className="danmaku-form" onSubmit={event => {
          event.preventDefault();
          if (busy) return;
          const submitter = (event.nativeEvent as SubmitEvent).submitter;
          if (submitter instanceof HTMLButtonElement) followResults(submitter);
          const method = !plugin.canFindMatches || submitter?.getAttribute('value') === 'match' ? 'match' : 'search';
          run(worker => lookup(worker, method, serviceValues(), false), 'online');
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
            {plugin.canFindMatches && <button type="submit" className="primary" aria-disabled={busy}>{t('danmaku:search')}</button>}
            <button type="submit" value="match" className={plugin.canFindMatches ? 'secondary' : 'primary'} aria-disabled={busy}>
              {t(media || readFingerprint ? 'danmaku:match' : 'danmaku:matchDetails')}</button>
          </div>
        </form>
        {request?.source === 'online' && <CommentFeedback role="status">{t('danmaku:loading')}</CommentFeedback>}
        {error?.source === 'online' && <CommentFeedback>{t(error.message)}</CommentFeedback>}
        {!busy && matches?.length === 0 && <CommentFeedback role="status">{t('danmaku:noMatches')}</CommentFeedback>}
        {results}
      </PlaybackOptions>
      {saveError && <p role="alert">{t('danmaku:saveFailed')}</p>}
    </>}
    {error?.source === 'panel' && <CommentFeedback>{t(error.message)}</CommentFeedback>}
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
  const setEnabled = (value: boolean) => {
    props.selection.current.requested = value;
    setting.update(value ? 'true' : 'false');
  };
  usePlayerAction('d', () => setEnabled(!enabled));
  return <div className="danmaku-panel">
    <SettingSwitch label={t('danmaku:enable')} checked={enabled} onChange={setEnabled}
      description={enabled ? undefined : t('danmaku:autoMatchHint')} />
    {setting.failed && <p role="status">{t('common:preferenceError')}</p>}
    {setting.loaded && enabled && <DanmakuSession {...props} />}
  </div>;
}
