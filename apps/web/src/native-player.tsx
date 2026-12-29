import { headsetNotice, message as localText, pluginLabel } from '@mediamanager/i18n';
import { PlayerPanels } from './player-panels';
import { maximumPlaybackRate, playbackLevels } from '@mediamanager/app-state/playback-levels';
import { mediaFailureCode } from '@mediamanager/app-state/playback-recovery';
import { hostSafeArea, useWindowAppearance } from './window-appearance';
import { useVideoDirection } from './video-fullscreen';
import { useDevicePreferences } from './device-preferences';
import { BackScope, useBackAction } from '@mediamanager/app-state/back-stack';
import { useMessages } from '@mediamanager/i18n/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Channel, invoke } from '@tauri-apps/api/core';
import type { CertificateChallenge } from '@mediamanager/host-core/web-engine';
import { CertificatePrompt } from './certificate-prompt';
import { Icon, useIdleControls } from './transport';
import { PlayerIcon } from './icon';
import { Brand } from './brand';
import { StatisticsPanel } from './playback-statistics';
import { browserQualityNetwork } from '@mediamanager/app-state/quality-preferences';
import { nativeLibraryPlayback, nativeMaskSource, openNativePreview, readNativeStatistics, type NativePlaybackStatus } from './native-library-playback';
import { openLibrarySource } from './library-source';
import { leaveLocalStage, panelCommand, readPanelStatus } from './native-stage';
import { panelSnapshot } from './native-panel-status';
import type { LibraryHost } from './library-host-port';
import { DanmakuPanel } from './danmaku-panel';
import { PlaybackFilterControls } from './playback-filter-controls';
import { nativePlaybackFilters, nativeShaderTarget } from './native-library-playback';
import { VideoShaderControls } from './video-shader-controls';
import { LocalReader, readerExtensions, type DownloadBook } from './local-reader';
import { useLocalPhotos } from './local-photos';
import { ServerLibrary } from './server-library';
import { BrandScopeCapsule, FileActions, LocalPlaybackStart, NetworkStreamModal, ShellActionsProvider, type WorkspaceMenu } from './shell-bar';
import { HeadsetOptions } from './headset-options';
import { NativeDirectQuality, NativeTrackMenus } from './native-tracks';
import { nativeWorkspaces, type WorkspaceCatalog } from './native-workspace';
import { WorkspaceStage } from './workspace-stage';
import type { PlaybackTracks } from '../../tauri/playback/tracks';
import { localAudio } from '@mediamanager/libmedia-custom/local-library';
import type { SavedHeadsetLayout } from './headset-layout';
import { setLibraryAssetTransport } from './library-asset';

setLibraryAssetTransport(invoke);

interface Status extends NativePlaybackStatus {
  restoredDocument?: number;
  separateHeaderControls?: boolean;
  windowFullscreen?: boolean | null;
  immersiveActive?: boolean;
  headsetPanel?: boolean;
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
  async fetch(request, signal) {
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    const abort = () => { void invoke('cancel_library_http', { id }).catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try { return await invoke<Awaited<ReturnType<LibraryHost['fetch']>>>('library_http', { id, request }); }
    finally { signal.removeEventListener('abort', abort); }
  },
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

// Private windows don't mount ServerLibrary. They only read the app's appearance,
// never a separate theme from the temporary browsing profile.
function followAppTheme() {
  let revision = 0;
  const refresh = () => {
    const request = ++revision;
    void nativeHost.storage({ operation: 'readPreference', name: 'settings_theme' }).then(theme => {
      if (request === revision && (theme === 'light' || theme === 'dark')) document.documentElement.dataset.theme = theme;
    }).catch(() => { /* Keep the launch palette while the preference store is unavailable. */ });
  };
  const changed = (event: StorageEvent) => {
    if (event.key === 'mediamanager.theme' && (event.newValue === 'light' || event.newValue === 'dark')) {
      revision++;
      document.documentElement.dataset.theme = event.newValue;
    }
  };
  refresh();
  window.addEventListener('focus', refresh);
  window.addEventListener('storage', changed);
  return () => {
    revision++;
    window.removeEventListener('focus', refresh);
    window.removeEventListener('storage', changed);
  };
}

function ServerCertificatePrompts() {
  const [queue, setQueue] = useState<CertificateChallenge[]>([]);
  useEffect(() => {
    let active = true;
    try {
      const channel = new Channel<CertificateChallenge | { id: string; closed: true }>();
      channel.onmessage = event => {
        if (!active) return;
        setQueue(items => 'closed' in event ? items.filter(item => item.id !== event.id) : [...items, event]);
      };
      void invoke('certificate_prompts', { channel }).catch(() => {});
    } catch { /* Older shells without channels keep strict certificate checks. */ }
    return () => { active = false; };
  }, []);
  const challenge = queue[0];
  if (!challenge) return null;
  return <CertificatePrompt key={challenge.id} challenge={challenge} answer={async allow => {
    await invoke('certificate_decision', { id: challenge.id, allow }).catch(() => {});
    setQueue(items => items.filter(item => item.id !== challenge.id));
  }} />;
}

export function NativePlayerApp() {
  const t = useMessages();
  const [connectOnEntry, setConnectOnEntry] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState<boolean>(), [switching, setSwitching] = useState(false);
  const [state, setState] = useState<Status>({ title: null, time: 0, duration: 0, paused: true, ended: false });
  const levels = useMemo(() => {
    const revision = state.trackRevision;
    if (!revision || !state.levels) return;
    return playbackLevels(state.levels, maximumPlaybackRate, async (key, value) => {
      const current = await panelCommand<Status>('playback_level', { revision, key, value });
      setState(previous => previous.trackRevision === revision ? current : previous);
    });
  }, [state.trackRevision, !!state.levels]);
  useEffect(() => { if (state.levels) levels?.refresh(state.levels); }, [levels, state.levels]);
  const [trackList, setTrackList] = useState<PlaybackTracks>();
  const maskSource = useMemo(() => nativeMaskSource(state.trackRevision, state.videoMaskProviders),
    [state.videoMaskProviders?.join('/'), state.trackRevision]);
  const media = trackList?.revision === state.trackRevision ? trackList : undefined;
  const filterTarget = useMemo(() => nativePlaybackFilters(state), [state.trackRevision, state.playbackFilters?.join('/')]);
  const shaderTarget = useMemo(() => nativeShaderTarget(state),
    [state.trackRevision, state.videoShaderAvailable, state.shaderAdapter, state.appleSilicon, state.videoShaderTier]);
  useEffect(() => { if (!state.trackRevision) setTrackList(undefined); }, [state.trackRevision]);
  const [problem, setError] = useState(''), [immersive, setImmersive] = useState(false);
  const [statusError, setStatusError] = useState<'diagnostics:videoFailed' | 'player:stateUnavailable'>();
  const error = problem || (statusError ? t(statusError) : '');
  const [catalog, setCatalog] = useState<WorkspaceCatalog>();
  const [workspacePlugins, setEntries] = useState<ReturnType<WorkspaceCatalog['list']>>([]);
  const entries = useMemo(() => workspacePlugins.map(item => ({ ...item, name: pluginLabel(item.manifest) })), [workspacePlugins, t]);
  const [workspace, setWorkspace] = useState<{ id: string; initialMedia?: string }>();
  const [workspaceMenu, setWorkspaceMenu] = useState<WorkspaceMenu>();
  const [workspacesReady, ready] = useState(false);
  useEffect(() => {
    if (import.meta.env.PROD || !workspacesReady || catalog?.privateWindow) return;
    if (workspace) sessionStorage.setItem('dev.workspace', workspace.id);
    else sessionStorage.removeItem('dev.workspace');
  }, [workspacesReady, workspace, catalog]);
  function openWorkspace(id: string, initialMedia?: string) { setWorkspace({ id, initialMedia }); }
  const [download, setDownload] = useState<{ resume(): Promise<void>; signal: AbortSignal }>();
  const [reading, setReading] = useState<File | DownloadBook>();
  useLayoutEffect(() => {
    const lifetime = download?.signal ?? (reading instanceof File ? undefined : reading?.signal);
    if (!lifetime) return;
    const close = () => {
      if (download) {
        setDownload(current => current === download ? undefined : current);
        setState(previous => ({ title: null, time: 0, duration: 0, paused: true, ended: false, safeAreaPixels: previous.safeAreaPixels }));
      } else setReading(current => current === reading ? undefined : current);
    };
    if (lifetime.aborted) { close(); return; }
    lifetime.addEventListener('abort', close, { once: true });
    return () => lifetime.removeEventListener('abort', close);
  }, [download, reading]);
  const [streamModalOpen, setStreamModalOpen] = useState(false);
  const workspaceVisible = !!workspace && !download && !reading;
  useEffect(() => {
    let active = true;
    let stopThemeSync: (() => void) | undefined;
    void nativeWorkspaces(nativeHost).then(result => {
      if (active && result) {
        setCatalog(result); setEntries(result.list());
        if (result.privateWindow) {
          stopThemeSync = followAppTheme();
          setLibraryOpen(false);
          const id = result.browser();
          if (id) setWorkspace({ id });
          else void result.closePrivateWindow();
        } else if (!import.meta.env.PROD) {
          const id = sessionStorage.getItem('dev.workspace');
          if (id && result.list().some(item => item.enabled && item.id === id)) {
            setLibraryOpen(true);
            setWorkspace({ id });
          }
        }
      }
    }, () => { if (active) setError(localText('workspace:openFailed')); }).finally(() => { if (active) ready(true); });
    return () => { active = false; stopThemeSync?.(); };
  }, []);
  const audioOnly = !!state.title && !state.displayAspect && !download && localAudio({ name: state.title, type: '' });
  const keepControlsVisible = state.keepControlsVisible || audioOnly;
  // The host can report a playing startup file before the workspace catalog
  // resolves. Bind pointer input and start the idle clock on the same commit
  // that installs the transport, including when returning from another stage.
  const stageVisible = workspacesReady && libraryOpen !== undefined && !reading && (!!download || !libraryOpen && !workspace);
  const { stage, inactive, wake, hide } = useIdleControls(stageVisible && !state.paused && !state.ended &&
    !error && !state.notice && !state.buffering && !keepControlsVisible ? state.title : null);
  // A restored surface can report playable tracks before the workspace catalog
  // resolves. Acknowledge only the transport committed in this document.
  const mountedControls = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (state.restoredDocument === undefined || !state.title || !state.trackRevision || state.immersiveActive ||
      !workspacesReady || libraryOpen !== false || workspaceVisible || reading || download || !stage.current) return;
    mountedControls.current = state.restoredDocument;
    return () => { mountedControls.current = undefined; };
  }, [state.restoredDocument, state.title, state.trackRevision, state.immersiveActive, workspacesReady,
    libraryOpen, workspaceVisible, reading, download, stage]);
  useEffect(() => {
    if (workspaceVisible || reading) return;
    let active = true;
    let timer: number;
    const poll = async () => {
      try {
        const next = await readPanelStatus<Status>(mountedControls.current);
        if (active && next) {
          document.documentElement.toggleAttribute('data-headset-panel', !!next.headsetPanel);
          setStatusError(undefined);
          setState(previous => panelSnapshot(previous, next));
          if (libraryOpen && next.title && !download) setLibraryOpen(false);
        }
        if (active && libraryOpen === undefined) setLibraryOpen(!next?.title);
      } catch (reason) {
        if (active) {
          setStatusError(mediaFailureCode(reason) === 'media-video-output' ? 'diagnostics:videoFailed' : 'player:stateUnavailable');
          if (libraryOpen === undefined) setLibraryOpen(true);
        }
      }
      if (active) timer = window.setTimeout(poll, libraryOpen ? 750 : 200);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [libraryOpen, workspaceVisible, download, reading]);

  async function command(name: string, args?: Record<string, unknown>) {
    try { setError(''); setState(await panelCommand<Status>(name, args)); return true; }
    catch {
      setError(name === 'choose_file' ? localText('diagnostics:documentUnavailable')
        : name === 'picture_in_picture' ? localText('library:outputError')
        : name === 'stop' ? localText('diagnostics:stopFailed') : localText('player:levelFailed'));
      return false;
    }
  }
  async function toggle() {
    if (state.ended) await command('seek', { seconds: 0 });
    await command('set_paused', { paused: !state.paused && !state.ended });
  }
  const fullscreen = useRef({ requested: false, applied: false, revision: 0 });
  const windowFullscreen = useRef(false);
  useEffect(() => {
    if (state.windowFullscreen == null) return;
    // React enters immediately. Only an observed native exit should undo it.
    const exited = windowFullscreen.current && !state.windowFullscreen;
    windowFullscreen.current = state.windowFullscreen;
    if (exited && fullscreen.current.requested) {
      fullscreen.current = { requested: false, applied: false, revision: fullscreen.current.revision + 1 };
      setImmersive(false);
    }
  }, [state.windowFullscreen]);
  const full = useCallback(async (enabled: boolean) => {
    // The window can resize before the bridge returns its playback status. Escape
    // must already target fullscreen, even while the enter command is pending.
    const request = fullscreen.current;
    const revision = ++request.revision;
    request.requested = enabled;
    setImmersive(enabled);
    try {
      await panelCommand<Status>('fullscreen', { enabled });
      request.applied = enabled;
      return true;
    } catch {
      if (request.revision === revision) {
        request.requested = request.applied;
        setImmersive(request.applied);
        setError(localText('diagnostics:fullscreenFailed'));
      }
      return false;
    }
  }, []);
  useEffect(() => {
    if (!state.title && fullscreen.current.requested) void full(false);
  }, [state.title, full]);
  const { automatic } = useDevicePreferences();
  const openedVideo = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!state.title) { openedVideo.current = undefined; return; }
    if (!state.displayAspect || state.headsetPanel || workspaceVisible || libraryOpen !== false) return;
    if (openedVideo.current === state.title) return;
    openedVideo.current = state.title;
    if (automatic.value === 'true' && !immersive) void full(true);
  }, [state.title, state.displayAspect, state.headsetPanel, workspaceVisible, libraryOpen, automatic.value, immersive, full]);
  useBackAction('files', libraryOpen === false && !workspace ? () => enterLibrary(false) : undefined);
  async function stopOrReturn() {
    if (switching) return;
    setSwitching(true);
    try {
      if (fullscreen.current.requested && !await full(false)) return;
      if (!download) return await command('stop');
      await download.resume();
      setState({ title: null, time: 0, duration: 0, paused: true, ended: false, safeAreaPixels: state.safeAreaPixels });
      setError('');
      setDownload(undefined);
    } catch { setError(localText('workspace:restoreFailed')); }
    finally { setSwitching(false); }
  }
  useBackAction('stage', download || !libraryOpen && state.title && !workspace
    ? () => fullscreen.current.requested ? full(false) : stopOrReturn() : undefined);
  useBackAction('immersive', immersive ? () => full(false) : undefined);
  const safeArea = hostSafeArea(state.safeAreaPixels);
  useWindowAppearance(download || !libraryOpen && !workspace && state.title ? 'video' : undefined, immersive, useVideoDirection(state.displayAspect));
  async function enterLibrary(connect = true) {
    setSwitching(true);
    try {
      if (fullscreen.current.requested && !await full(false)) return;
      await leaveLocalStage();
      setState(previous => ({ title: null, time: 0, duration: 0, paused: true, ended: false, safeAreaPixels: previous.safeAreaPixels }));
      setConnectOnEntry(connect);
      setLibraryOpen(true);
    } catch { setError(localText('diagnostics:stopFailed')); }
    finally { setSwitching(false); }
  }
  const photos = useLocalPhotos(setError);
  const bookPicker = useRef<HTMLInputElement>(null);
  const browserButton = useRef<HTMLButtonElement>(null);
  const browserId = libraryOpen === false && !state.title && !download ? catalog?.browser() : undefined;
  // Stopping a file or leaving a workspace returns to the browser shortcut.
  // Reading temporarily covers the same view and restores its own entry point.
  const browserEntry = workspacesReady && !workspace && browserId;
  const pendingShortcut = useRef(false);
  useLayoutEffect(() => { pendingShortcut.current = !!browserEntry; }, [browserEntry]);
  useLayoutEffect(() => {
    // The host can clear the title one render before the stop command unlocks the button.
    if (switching || !pendingShortcut.current) return;
    pendingShortcut.current = false;
    browserButton.current?.focus({ preventScroll: true });
  }, [browserEntry, switching]);
  if (libraryOpen === undefined || !workspacesReady) return <main className="native-stage" aria-busy="true"><Brand /></main>;
  const libraryActive = libraryOpen && !workspace && !reading;
  const returnTitle = download ? error ? t('home:retry') : t('library:backToDownloads') : t('library:library');
  const returnButton = <button className={state.title ? 'panel-button' : 'secondary'} aria-label={returnTitle} title={returnTitle}
    disabled={switching} onClick={() => download ? void stopOrReturn() : void enterLibrary()}>
    <PlayerIcon name={download ? 'back' : 'library'} />{!state.title && <span>{returnTitle}</span>}</button>;
  const files = !download && <button className="panel-button" aria-label={t('player:openFile')} title={t('player:openFile')}
    disabled={switching} onClick={() => void command('choose_file')}><PlayerIcon name="folder" /></button>;
  const chooseNativeFile = async (audioOnly = false) => {
    setSwitching(true);
    try {
      const next = await panelCommand<Status>('choose_file', { audioOnly });
      if (next.title) { setError(''); setState(next); setLibraryOpen(false); }
    } catch { setError(localText('diagnostics:documentUnavailable')); }
    finally { setSwitching(false); }
  };
  const nativeShellActions = {
    isNative: true,
    workspaceMenu,
    showWorkspaceMenu: (button: HTMLButtonElement, leave: () => Promise<void>) => {
      if (!workspace || catalog?.privateWindow) return;
      let leaving = false;
      setWorkspaceMenu({
        workspaceId: workspace.id,
        trigger: { current: button }, anchor: { current: button.parentElement },
        close: () => setWorkspaceMenu(undefined),
        choose: action => {
          if (leaving) return;
          leaving = true;
          // A workspace owns the video surface until its tabs are released.
          void leave().then(() => {
            setConnectOnEntry(false);
            setLibraryOpen(true);
            action();
          });
        },
      });
    },
    activeLocalLabel: state.title ?? undefined,
    localError: error || (state.notice ? headsetNotice(state.notice) : undefined),
    localBusy: switching,
    workspaces: entries,
    onOpenWorkspace: openWorkspace,
    onToggleWorkspacePlugin: catalog ? async (id: string, enabled: boolean) => {
      await catalog.enable(id, enabled);
      setEntries(catalog.list());
    } : undefined,
    onChooseFiles: () => void chooseNativeFile(),
    onChooseMusic: () => void chooseNativeFile(true),
    onChooseBooks: () => bookPicker.current?.click(),
    onChoosePhotos: photos.open,
    onOpenStreamModal: () => setStreamModalOpen(true),
    onOpenLocalStage: () => setLibraryOpen(false),
  };
  return <ShellActionsProvider value={nativeShellActions}>
  <ServerCertificatePrompts />
  {photos.controls}
  <input type="file" ref={bookPicker} accept={readerExtensions} className="hidden" aria-label={t('home:bentoBooks')}
    onChange={({ currentTarget }) => {
      const file = currentTarget.files?.[0];
      currentTarget.value = '';
      if (file) setReading(file);
    }} />
  <NetworkStreamModal open={streamModalOpen} onClose={() => setStreamModalOpen(false)} onPlay={async stream => {
    setSwitching(true);
    try {
      const next = await panelCommand<Status>('open_network', {
        media: { url: stream.url, title: stream.title, seconds: 0, paused: false },
      });
      setState(next);
      setError('');
      setLibraryOpen(false);
    } catch { setError(localText('diagnostics:networkFailed')); }
    finally { setSwitching(false); }
  }} />
  {!catalog?.privateWindow && <main className="app native-library" hidden={!libraryActive} inert={!libraryActive} style={libraryActive ? safeArea : { display: 'none' }}>
    <header className="top mm-topbar" data-shell="true">
      <BrandScopeCapsule
        scopeLabel={t('home:start')}
        inStartHub={!connectOnEntry}
        onStartHub={() => setConnectOnEntry(false)}
        onLocalMedia={() => setLibraryOpen(false)}
      />
      <FileActions library stream={() => setStreamModalOpen(true)} toggle={() => setLibraryOpen(false)} />
    </header>
    <ServerLibrary foreground={libraryActive} retainForReader={libraryOpen && !workspace && !!reading}
      connectOnEntry={connectOnEntry} openSource={openNativeLibrary} playback={nativeLibraryPlayback} files={() => setLibraryOpen(false)}
      localItems={photos.items.length ? photos.items : undefined} />
  </main>}
  {workspace && catalog && <BackScope active={workspaceVisible}><WorkspaceStage key={workspace.id} catalog={catalog} pluginId={workspace.id} initialMedia={workspace.initialMedia} style={safeArea}
    suspended={!!download || !!reading} onRead={setReading} onPlay={(resume, signal) => { setError(''); setDownload({ resume, signal }); }}
    onLeave={() => {
      setWorkspaceMenu(undefined);
      if (catalog.privateWindow) void catalog.closePrivateWindow();
      else setWorkspace(undefined);
    }} /></BackScope>}
  {reading && <LocalReader host={nativeHost} file={reading} back={() => setReading(undefined)} />}
  {stageVisible && <main className={'native-stage' + (inactive ? ' inactive' : '')} style={safeArea} ref={stage}
    data-empty={!state.title || undefined} data-immersive={immersive || undefined}
    inert={state.immersiveActive} aria-label={t('player:mediaPlayer')}>
    {state.title ? <PlayerPanels stage={stage} wake={wake} title={state.title} audioOnly={audioOnly} leading={download ? undefined : returnButton}
      separateHeaderControls={state.separateHeaderControls}
      exitImmersive={immersive ? () => void full(false) : undefined}
      exitPlayback={() => void stopOrReturn()} files={files} chapters={media?.chapters}
      quality={media?.manifest && <NativeDirectQuality key={media.revision} manifest={media.manifest} revision={media.revision}
        clock={state} onRead={setTrackList} />}
      playback={{
        hide: keepControlsVisible ? wake : hide, levels, state, mediaId: state.trackRevision || state.documentRevision || state.title,
        nativePreview: !audioOnly && state.trackRevision ? { revision: state.trackRevision, open: openNativePreview } : undefined,
        pipActive: state.pictureInPictureActive,
        onPip: !audioOnly && state.pictureInPictureAvailable ? () => void command('picture_in_picture', {
          revision: state.trackRevision, exit: !!state.pictureInPictureActive, live: false,
        }) : undefined,
        immersive, onToggle: () => void toggle(), onSeek: seconds => void command('seek', { seconds }),
        onFull: () => void full(!immersive), onStop: () => void stopOrReturn(),
      }}
      tracks={state.trackRevision ? <NativeTrackMenus key={state.trackRevision} revision={state.trackRevision}
        media={media} collision={state.subtitleCollision} onRead={setTrackList} /> : null}
      comments={!audioOnly && state.trackRevision ? <DanmakuPanel key={'comments-' + state.trackRevision} stage={stage} host={nativeHost}
        maskSource={maskSource}
        fingerprint={{ title: state.title.replace(/\.[^.]+$/, ''), fileName: state.title, durationSeconds: state.duration }}
        clock={state} levels={levels} readFingerprint={() => invoke('playback_fingerprint', { revision: state.trackRevision })}
        readLocalSidecar={state.canReadLocalCompanion ? () => invoke('playback_comment_sidecar', { revision: state.trackRevision }) : undefined} /> : null}
      effects={<>
        <PlaybackFilterControls key={'filters-' + state.trackRevision} target={filterTarget} host={nativeHost} />
        {!audioOnly && <VideoShaderControls host={nativeHost} key={'shader-' + state.trackRevision} target={shaderTarget} />}
      </>}
      headset={!audioOnly && state.immersiveAvailable && <HeadsetOptions host={nativeHost} key={state.documentRevision ?? state.title}
        title={state.title} stereoMode={state.stereoMode} projectionMode={state.projectionMode} displayAspect={state.displayAspect} hasSubtitles={state.hasSubtitles}
        saved={state.savedLayout} loading={state.layoutPending} spatialDepthAvailable={state.spatialDepthAvailable}
        save={layout => command('save_headset_layout', { documentRevision: state.documentRevision, layout })}
        enter={args => command('enter_immersive', { ...args, documentRevision: state.documentRevision })} />}
      settings={<StatisticsPanel read={readNativeStatistics} />} /> : download ? returnButton : <>
      <header className="native-header mm-topbar">
        <BrandScopeCapsule scopeLabel={t('home:localMedia')} inLocalMedia
          onBack={() => void enterLibrary(false)} onStartHub={() => void enterLibrary(false)} />
        {browserId && <button ref={browserButton} type="button" className="mm-pill-btn" aria-label={t('home:browser')} title={t('home:browser')}
          disabled={switching} onClick={() => openWorkspace(browserId)}>
          <Icon name="globe" size={18} /><span>{t('home:browser')}</span>
        </button>}
      </header>
      <LocalPlaybackStart items={photos.items} />
    </>}
    {(state.title || download) && nativeShellActions.localError && <p className="native-error" role="alert">{nativeShellActions.localError}</p>}
  </main>}
  </ShellActionsProvider>;
}
