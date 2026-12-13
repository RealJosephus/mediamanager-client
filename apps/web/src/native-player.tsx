import { useBackAction } from '@mediamanager/app-state/back-stack';
import { useMessages } from '@mediamanager/i18n/react';
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Icon, Transport, useIdleControls } from './transport';
import { Brand } from './brand';
import { StatisticsPanel } from './playback-statistics';
import { browserQualityNetwork } from '@mediamanager/app-state/quality-preferences';
import { nativeLibraryPlayback, nativeMaskSource, readNativeStatistics, type NativePlaybackStatus } from './native-library-playback';
import { openLibrarySource } from './library-source';
import { leaveLocalStage, panelCommand, readPanelStatus } from './native-stage';
import type { LibraryHost } from './library-host-port';
import { DanmakuPanel } from './danmaku-panel';
import { PlaybackFilterControls } from './playback-filter-controls';
import { nativePlaybackFilters, nativeShaderTarget } from './native-library-playback';
import { VideoShaderControls } from './video-shader-controls';
import { ServerLibrary } from './server-library';
import { HeadsetOptions } from './headset-options';
import { NativeTrackMenus } from './native-tracks';
import { nativeWorkspaces, type WorkspaceCatalog } from './native-workspace';
import { WorkspaceMenu, WorkspaceStage } from './workspace-stage';
import type { PlaybackTracks } from '../../tauri/playback/tracks';
import type { SavedHeadsetLayout } from './headset-layout';

interface Status extends NativePlaybackStatus {
  immersiveActive?: boolean;
  canReadLocalCompanion?: boolean;
  immersiveAvailable?: boolean; spatialDepthAvailable?: boolean; notice?: string; documentRevision?: number;
  stereoMode?: string; projectionMode?: string; displayAspect?: number; hasSubtitles?: boolean; savedLayout?: SavedHeadsetLayout; layoutPending?: boolean;
}

const nativeHost: LibraryHost = {
  async qualityNetwork() {
    try {
      const { network } = await invoke<{ network?: string }>('quality_network');
      if (network === 'metered' || network === 'standard') return network;
    } catch { /* Desktop WebViews may expose the network class directly. */ }
    return browserQualityNetwork(navigator);
  },
  transfer: request => invoke('library_offline', { request }),
  storage: request => invoke('library_storage', { request }),
  fetch: request => invoke('library_http', { request }),
  extractors: () => invoke<string[]>('library_extractor', { request: { operation: 'list' } }).catch(() => []),
  async extract(request, signal) {
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    const abort = () => { void invoke('library_extractor', { request: { operation: 'cancel', id } }).catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await invoke<Record<string, unknown>>('library_extractor', { request: { ...request, operation: 'extract', id } });
    } finally { signal.removeEventListener('abort', abort); }
  },
};
function openNativeLibrary() { return openLibrarySource(nativeHost); }

export function NativePlayerApp() {
  const t = useMessages();
  const [connectOnEntry, setConnectOnEntry] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState<boolean>(), [switching, setSwitching] = useState(false);
  const [state, setState] = useState<Status>({ title: null, time: 0, duration: 0, paused: true, ended: false });
  const [trackList, setTrackList] = useState<PlaybackTracks>();
  const maskSource = useMemo(() => nativeMaskSource(state.trackRevision, state.videoMaskProviders),
    [state.videoMaskProviders?.join('/'), state.trackRevision]);
  const media = trackList?.revision === state.trackRevision ? trackList : undefined;
  const filterTarget = useMemo(() => nativePlaybackFilters(state), [state.trackRevision, state.playbackFilters?.join('/')]);
  const shaderTarget = useMemo(() => nativeShaderTarget(state),
    [state.trackRevision, state.videoShaderAvailable, state.shaderAdapter, state.appleSilicon, state.videoShaderTier]);
  useEffect(() => { if (!state.trackRevision) setTrackList(undefined); }, [state.trackRevision]);
  const [error, setError] = useState(''), [immersive, setImmersive] = useState(false);
  const [catalog, setCatalog] = useState<WorkspaceCatalog>();
  const [entries, setEntries] = useState<ReturnType<WorkspaceCatalog['list']>>([]);
  const [workspace, setWorkspace] = useState<string>();
  useEffect(() => {
    let active = true;
    void nativeWorkspaces(nativeHost).then(result => {
      if (active && result) { setCatalog(result); setEntries(result.list()); }
    }, reason => { if (active) setError(String(reason)); });
    return () => { active = false; };
  }, []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => { if (!state.title) setSettingsOpen(false); }, [state.title]);
  const { stage, inactive, wake } = useIdleControls(!state.paused && !state.ended && !state.keepControlsVisible ? state.title : null);
  useEffect(() => {
    if (workspace) return;
    let active = true;
    let timer: number;
    const poll = async () => {
      try {
        const next = await readPanelStatus<Status>();
        if (active && next) {
          setState(previous => libraryOpen && !next.title && !next.notice &&
            JSON.stringify(next.safeAreaPixels) === JSON.stringify(previous.safeAreaPixels) ? previous : next);
          if (libraryOpen && next.title) setLibraryOpen(false);
        }
        if (active && libraryOpen === undefined) setLibraryOpen(!next?.title);
      } catch (reason) {
        if (active) { setError(String(reason)); if (libraryOpen === undefined) setLibraryOpen(true); }
      }
      if (active) timer = window.setTimeout(poll, libraryOpen ? 750 : 200);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [libraryOpen, workspace]);

  async function command(name: string, args?: Record<string, unknown>) {
    try { setError(''); setState(await panelCommand<Status>(name, args)); return true; }
    catch (reason) { setError(String(reason)); return false; }
  }
  async function toggle() {
    if (state.ended) await command('seek', { seconds: 0 });
    await command('set_paused', { paused: !state.paused && !state.ended });
  }
  const full = useCallback(async (enabled: boolean) => {
    try { await panelCommand<Status>('fullscreen', { enabled }); setImmersive(enabled); }
    catch (reason) { setError(String(reason)); }
  }, []);
  useBackAction('files', libraryOpen === false && !workspace ? () => enterLibrary(false) : undefined);
  useBackAction('stage', !libraryOpen && state.title && !workspace ? () => command('stop') : undefined);
  useBackAction('immersive', immersive ? () => full(false) : undefined);
  useBackAction('drawer', settingsOpen ? () => setSettingsOpen(false) : undefined);
  const insets = state.safeAreaPixels;
  const scale = window.devicePixelRatio;
  const safeArea = insets && {
    '--host-top': (insets.top / scale) + 'px', '--host-right': (insets.right / scale) + 'px',
    '--host-bottom': (insets.bottom / scale) + 'px', '--host-left': (insets.left / scale) + 'px',
  } as CSSProperties;
  async function enterLibrary(connect = true) {
    setSwitching(true);
    try {
      if (immersive) await full(false);
      await leaveLocalStage();
      setState(previous => ({ title: null, time: 0, duration: 0, paused: true, ended: false, safeAreaPixels: previous.safeAreaPixels }));
      setConnectOnEntry(connect);
      setLibraryOpen(true);
    } catch (reason) { setError(String(reason)); }
    finally { setSwitching(false); }
  }
  if (libraryOpen === undefined) return <main className="native-stage" aria-busy="true"><Brand /></main>;
  const libraryActive = libraryOpen && !workspace;
  return <>
  <main className="app native-library" hidden={!libraryActive} inert={!libraryActive} style={libraryActive ? safeArea : { display: 'none' }}>
    <header className="top" data-shell="true"><Brand />
      <button className="secondary" onClick={() => setLibraryOpen(false)}>{t('player:localPlayback')}</button>
    </header>
    <ServerLibrary foreground={libraryActive} connectOnEntry={connectOnEntry} openSource={openNativeLibrary} playback={nativeLibraryPlayback} files={() => setLibraryOpen(false)}
      spaces={catalog && entries.length ? <WorkspaceMenu catalog={catalog} disabled={switching} entries={entries}
        open={setWorkspace} onChange={setEntries} onError={setError} /> : undefined}
      quickStart={<section><Icon name="folder" size={40} /><h2>{t('home:quick')}</h2><p>{t('home:local')}</p>
        <button className="primary" disabled={switching} onClick={async () => {
          setSwitching(true);
          try {
            const next = await panelCommand<Status>('choose_file');
            if (next.title) { setState(next); setLibraryOpen(false); }
          } catch (reason) { setError(String(reason)); }
          finally { setSwitching(false); }
        }}>{t('player:openFile')}</button>
        {error && <p role="alert" className="error">{error}</p>}
      </section>} />
  </main>
  {workspace && catalog ? <WorkspaceStage catalog={catalog} pluginId={workspace} style={safeArea}
    onLeave={() => setWorkspace(undefined)} /> : !libraryOpen && <main className={'native-stage' + (inactive ? ' inactive' : '')} style={safeArea} ref={stage}
    inert={state.immersiveActive} aria-label={t('player:mediaPlayer')}>
    <header className="native-header">
      {state.title ? <h1 title={state.title}>{state.title}</h1> : <Brand />}
      {!state.title && catalog && <WorkspaceMenu catalog={catalog} disabled={switching} entries={entries}
        open={setWorkspace} onChange={setEntries} onError={setError} />}
      <button className="secondary" aria-label={t('library:library')} disabled={switching} onClick={() => void enterLibrary()}>
        <Icon name="film" /><span>{t('library:library')}</span></button>
      <button className="secondary" aria-label={t('player:openFile')} disabled={switching} onClick={() => void command('choose_file')}>
        <Icon name="folder" /><span>{t('player:openFile')}</span></button>
    </header>
    {(error || state.notice) && <p className="native-error" role="alert">{error || state.notice}</p>}
    {state.title && <button className="secondary native-settings-toggle" id="native-settings-toggle" aria-controls="native-settings"
      aria-expanded={settingsOpen} onClick={() => setSettingsOpen(open => !open)}>{t('player:playbackSettings')}</button>}
    {state.title && <div className="native-statistics" id="native-settings" data-expanded={settingsOpen} onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented && settingsOpen) {
        event.preventDefault(); setSettingsOpen(false); document.getElementById('native-settings-toggle')?.focus();
      }
    }}>
      {state.trackRevision ? <NativeTrackMenus key={state.trackRevision} revision={state.trackRevision}
        tracks={media?.tracks ?? []} onRead={setTrackList} /> : null}
      <StatisticsPanel read={readNativeStatistics} />
      <PlaybackFilterControls key={'filters-' + state.trackRevision} target={filterTarget} />
      <VideoShaderControls host={nativeHost} key={'shader-' + state.trackRevision} target={shaderTarget} />
      {state.trackRevision ? <DanmakuPanel key={'comments-' + state.trackRevision} stage={stage} host={nativeHost}
        maskSource={maskSource}
        fingerprint={{ title: state.title.replace(/\.[^.]+$/, ''), fileName: state.title, durationSeconds: state.duration }}
        clock={state} readFingerprint={() => invoke('playback_fingerprint', { revision: state.trackRevision })}
        readLocalSidecar={state.canReadLocalCompanion ? () => invoke('playback_comment_sidecar', { revision: state.trackRevision }) : undefined} /> : null}
      {state.pictureInPictureAvailable && <button className="secondary" onClick={() => void command('picture_in_picture')}>
        {t('player:pictureInPicture')}</button>}
      {state.immersiveAvailable && <HeadsetOptions host={nativeHost} key={state.documentRevision ?? state.title}
        title={state.title} stereoMode={state.stereoMode} projectionMode={state.projectionMode} displayAspect={state.displayAspect} hasSubtitles={state.hasSubtitles}
        saved={state.savedLayout} loading={state.layoutPending} spatialDepthAvailable={state.spatialDepthAvailable}
        save={layout => command('save_headset_layout', { documentRevision: state.documentRevision, layout })}
        enter={args => command('enter_immersive', { ...args, documentRevision: state.documentRevision })} />}
    </div>}
    {state.title && <Transport wake={wake} state={state} mediaId={state.trackRevision || state.documentRevision || state.title}
      chapters={media?.chapters} immersive={immersive} onToggle={() => void toggle()}
      onSeek={seconds => void command('seek', { seconds })} onFull={() => void full(!immersive)} onStop={() => void command('stop')} />}
  </main>}
  </>;
}
