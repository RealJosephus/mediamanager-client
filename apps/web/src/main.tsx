import { PlayerPanels } from './player-panels';
import { PlaybackErrorCard, playbackErrorText } from './playback-error';
import { connectWindowAppearance, useWindowAppearance } from './window-appearance';
import { useVideoFullscreen } from './video-fullscreen';
import { DevicePreferences, useDevicePreferences } from './device-preferences';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { directPlaybackFailure, mediaFailureCode, playbackFailureText } from '@mediamanager/app-state/video';
import { connectBackNavigation } from './back-navigation';
import { connectDesktopClose } from './native-window-close';
import { connectGamepadNavigation } from './gamepad-navigation';
import { renderDesignTokenStylesheet } from '@mediamanager/design-tokens';
import { applyLocaleEnvironment, i18n, textDirection } from '@mediamanager/i18n';
import { applyDecoderTracks, useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import { inspectLocalSelection, localAudio, localPhoto, type UnmatchedFile } from '@mediamanager/libmedia-custom/local-library';
import { droppedFiles } from './dropped-files';
import type { AssociatedAudioFile } from '@mediamanager/libmedia-custom/companion-audio';
import { loadPlaybackDecoder, playFile, playNetworkMovie, type FilePlayback } from './file-player';
import { preparePlaybackAudio } from './browser-levels';
import { browserDecoderAvailable } from './playback-probe';
import { Icon, PlaybackPending, PlaybackOutput, useIdleControls } from './transport';
import { StatisticsPanel } from './playback-statistics';
import { AudioTracks, SubtitleTracks, usePictureInPictureAvailable } from './playback-tracks';
import { ChoiceMenu } from './selection-controls';
import { DirectQuality } from './playback-quality';
import { DanmakuPanel } from './danmaku-panel';
import { PlaybackFilterControls } from './playback-filter-controls';
import { VideoShaderControls } from './video-shader-controls';
import { bookFormat } from '@mediamanager/app-state/reading';
import { LocalReader, readerExtensions } from './local-reader';
import { photoTypes, useLocalPhotos } from './local-photos';
import { resolveDirectStream } from './direct-stream';
import { ServerLibrary } from './server-library';
import { BrandScopeCapsule, FileActions, LocalPlaybackStart, NetworkStreamModal, ShellActionsProvider, type ParsedDirectStream } from './shell-bar';
import { LocalShelves } from './local-shelves';
import './player.css';

type Probe = Awaited<ReturnType<typeof inspectLocalMedia>>;
type PreviousAudioSource = { index: number; trackIndex: number; allTracks: boolean };
const empty = { time: 0, duration: 0, paused: true, ended: false };

function resumeState(player: FilePlayback) {
  const tracks = player.captions?.tracks ?? [];
  function choice(id?: number) {
    const track = tracks.find(item => item.id === id);
    // A new playback route assigns its own stream IDs. Keep equally named tracks in menu order.
    return track && { label: track.label, occurrence: tracks.filter(item => item.label === track.label).indexOf(track) };
  }
  return { ...player.state(), subtitle: choice(player.captions?.selected()), secondary: choice(player.captions?.secondary?.selected()),
    primaryDelay: player.captions?.delayMs?.(0), secondaryDelay: player.captions?.delayMs?.(1),
    layout: player.captions?.layout?.(), levels: player.levels?.saved() };
}

function PlayerApp() {
  const t = useMessages();
  const { automatic } = useDevicePreferences();
  const picker = useRef<HTMLInputElement>(null), surface = useRef<HTMLDivElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const session = useRef<FilePlayback | null>(null), operation = useRef<AbortController | null>(null);
  const selection = useRef(0);
  const [connectOnEntry, setConnectOnEntry] = useState(false);
  const [startHubNonce, setStartHubNonce] = useState(0);
  const [reading, setReading] = useState<File>();
  const [books, setBooks] = useState<File[]>([]);
  const [libraryOpen, setLibraryOpen] = useState(true);
  const [titles, setTitles] = useState<ReturnType<typeof inspectLocalSelection>['titles']>([]), [index, setIndex] = useState(0);
  const [unmatched, explain] = useState<UnmatchedFile[]>([]);
  const pendingDrop = useRef<AbortController | null>(null);
  const [scanning, scan] = useState(false);
  const [audioIndex, setAudioIndex] = useState(0), [delay, setDelay] = useState(0);
  const [loadingAudioTracks, setLoadingAudioTracks] = useState(false);
  const [subtitleDelay, setSubtitleDelay] = useState(0);
  const [prepared, setPrepared] = useState<{ file: File; probe: Probe }>(), [state, setState] = useState(empty);
  const [networkStream, setNetworkStream] = useState<ParsedDirectStream>();
  const [streamModalOpen, setStreamModalOpen] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'opening' | 'playing'>('idle');
  const [issue, setError] = useState<string | { failure: ReturnType<typeof directPlaybackFailure> | 'home:streamUnavailable' }>('');
  const failure = typeof issue !== 'string' ? issue.failure : undefined;
  const error = typeof issue === 'string' ? issue : playbackErrorText(t, issue.failure);
  const [dragging, setDragging] = useState(false), [immersive, setImmersive] = useState(false);
  const title = titles[index], file = title?.file, companion = title?.companions[audioIndex];
  const queuedFile = useRef<File | undefined>(undefined);
  const activeMediaName = file?.name ?? networkStream?.title ?? null;
  const hideStage = !!failure && titles.length < 2 && !title?.companions.length;
  const mediaType = prepared?.file === file ? prepared?.probe?.contentType : undefined;
  const audioOnly = !!file && (mediaType ? mediaType.startsWith('audio/') : localAudio(file));
  const { stage, inactive, wake, hide } = useIdleControls(phase === 'playing' && !audioOnly && !error && !state.paused && !state.ended ? activeMediaName : null);
  const audio = session.current?.audio;
  const hasUnlistedAudio = session.current?.hasUnlistedAudioTracks?.();
  const captions = session.current?.captions;
  const pipAvailable = usePictureInPictureAvailable(session.current);
  const photos = useLocalPhotos(setError, () => {
    cancelDrop(); explain([]);
    if (session.current || operation.current) void stop();
  });
  function stop() {
    queuedFile.current = undefined;
    selection.current++;
    operation.current?.abort(); operation.current = null;
    const previous = session.current; session.current = null;
    setPhase('idle'); setImmersive(false); setLoadingAudioTracks(false); setState(empty);
    return previous?.destroy().catch(e => setError(String(e)));
  }
  function cancelDrop() {
    pendingDrop.current?.abort(); pendingDrop.current = null; scan(false);
  }
  async function drop(data: DataTransfer) {
    if (reading || document.querySelector('dialog[open], .book-reader')) return;
    cancelDrop();
    const request = new AbortController();
    pendingDrop.current = request;
    scan(true);
    try {
      const { files, directory } = await droppedFiles(data, request.signal);
      if (request.signal.aborted) return;
      choose(files, directory);
    } catch { if (!request.signal.aborted) setError(t('player:folderReadError')); }
    finally { if (pendingDrop.current === request) cancelDrop(); }
  }
  function choose(items: FileList | File[], directory = false) {
    if (reading || document.querySelector('dialog[open], .book-reader')) return;
    cancelDrop();
    const files = Array.from(items);
    if (!files.length) {
      if (directory) { explain([]); setError(t('player:emptyFolder')); }
      return;
    }
    const readable = files.filter(item => bookFormat(item.name));
    const pictures = files.filter(localPhoto);
    const { titles: selected, unmatched } = inspectLocalSelection(files.filter(item => !bookFormat(item.name)), directory);
    explain(unmatched);
    if (pictures.length) {
      const standalone = !readable.length && !selected.length;
      photos.replace(pictures, standalone);
      if (standalone) { void stop(); setError(''); return; }
    }
    if (readable.length && !selected.length && !directory && readable.length === 1) {
      void stop(); setNetworkStream(undefined); setBooks(readable); setError(''); setReading(readable[0]); return;
    }
    if (readable.length || selected.length) setBooks(readable);
    if (readable.length && !selected.length) {
      void stop(); setNetworkStream(undefined); setError(''); setLibraryOpen(false); setTitles([]); setPrepared(undefined); return;
    }
    if (!selected.length) {
      setError(t(unmatched.length ? 'player:subtitlesWithoutVideo' : 'player:emptyFolder'));
      return;
    }
    void stop(); setNetworkStream(undefined); setLibraryOpen(false); setPrepared(undefined); setError(''); setTitles(selected); setIndex(0); setAudioIndex(0); setDelay(0); setSubtitleDelay(0);
  }
  function select(next: number, play = false) {
    if (next === index) return;
    void stop(); setPrepared(undefined); setError(''); setIndex(next); setAudioIndex(0); setDelay(0); setSubtitleDelay(0);
    if (play) {
      queuedFile.current = titles[next]?.file;
      setImmersive(immersive);
      setPhase('opening');
    }
  }
  useEffect(() => {
    if (file && queuedFile.current === file && prepared?.file === file) {
      queuedFile.current = undefined;
      void start(companion);
    }
  }, [file, prepared, companion]);
  useEffect(() => {
    if (!file) return;
    let active = true;
    inspectLocalMedia(file).then(probe => { if (active) setPrepared({ file, probe }); })
      .catch(() => { if (active) setPrepared({ file, probe: undefined }); });
    return () => { active = false; };
  }, [file]);
  useEffect(() => {
    if (phase !== 'playing') return;
    const update = () => { if (session.current) setState(session.current.state()); };
    update();
    const timer = window.setInterval(update, 200);
    return () => clearInterval(timer);
  }, [phase]);
  useEffect(() => () => { pendingDrop.current?.abort(); operation.current?.abort(); void session.current?.destroy(); }, []);
  useWindowAppearance(immersive ? 'video' : undefined, immersive);
  useBackAction('files', !libraryOpen ? () => { setConnectOnEntry(false); setLibraryOpen(true); } : undefined);
  useBackAction('stage', !libraryOpen && phase !== 'idle' ? () => stop() : undefined);
  useBackAction('immersive', immersive ? () => {
    session.current?.setImmersive(false);
    setImmersive(false);
  } : undefined);

  async function start(source?: AssociatedAudioFile<File>, resume?: ReturnType<typeof resumeState>, allAudioTracks = false,
    previous?: PreviousAudioSource) {
    const container = surface.current, frame = stage.current;
    if (!container || !frame) return;
    if (!file && !networkStream) return;
    if (file && prepared?.file !== file) return;
    if (operation.current) return;
    preparePlaybackAudio();
    const controller = new AbortController();
    const reportPlaybackFailure = (reason: unknown) => {
      if (controller.signal.aborted) return;
      setError(!file || mediaFailureCode(reason) ? playbackFailureText(reason, !file) :
        reason instanceof Error ? reason.message : String(reason));
    };
    operation.current = controller; setError(''); setPhase('opening');
    if (!resume && phase === 'idle' && automatic.value === 'true' && !audioOnly) enterOnPlay();
    try {
      const stream = !file && networkStream ? await resolveDirectStream(networkStream, controller.signal)
        .catch(reason => { throw new Error(mediaFailureCode(reason) ?? 'media-open'); }) : undefined;
      controller.signal.throwIfAborted();
      if (!file && !stream) {
        setError({ failure: 'home:streamUnavailable' });
        void stop();
        return;
      }
      const open = (audio: AssociatedAudioFile<File> | undefined, allTracks: boolean) =>
        file
          ? playFile(container, frame, file, prepared!.probe, controller.signal, reportPlaybackFailure,
            { companion: audio, captions: title?.captions, allAudioTracks: allTracks })
          : playNetworkMovie(container, frame, {
            url: stream!.url,
            title: stream!.title,
            hasAudio: true,
            contentType: stream!.contentType,
            extension: stream!.extension,
            startTime: 0,
            audioIndices: [],
            isHls: stream!.isHls,
            playMethod: 'DirectPlay',
          }, controller.signal, reportPlaybackFailure);
      let player: FilePlayback, restoreTrack = -1;
      try { player = await open(source, allAudioTracks); }
      catch (reason) {
        if (!previous || controller.signal.aborted) throw reason;
        const name = source?.input.name ?? t('player:originalAudio');
        setError(t('player:audioSourceOpenFailed', { name }));
        setAudioIndex(previous.index);
        restoreTrack = previous.trackIndex;
        player = await open(title?.companions[previous.index], previous.allTracks);
      }
      if (controller.signal.aborted) { await player.destroy(); return; }
      session.current = player;
      if (!resume) {
        const { audio, captions } = player;
        await applyDecoderTracks([
          ...(audio?.tracks ?? []).map(track => ({ ...track, kind: 'audio' as const, selected: track.id === audio?.selected() })),
          ...(captions?.tracks ?? []).map(track => ({ ...track, kind: 'subtitle' as const, selected: track.id === captions?.selected() })),
        ], async (kind, id) => {
          controller.signal.throwIfAborted();
          await (kind === 'audio' ? audio : captions)?.select(id);
        }, -1).catch(reason => { if (!controller.signal.aborted) setError(String(reason)); });
        if (controller.signal.aborted) return;
      }
      player.audio?.delay?.(delay);
      await player.captions?.delay(resume?.primaryDelay ?? subtitleDelay);
      if (resume) {
        if (resume.paused) await player.pause();
        if (resume.levels) await player.levels?.update(resume.levels);
        const audio = player.audio, track = audio?.tracks[restoreTrack];
        if (audio && track && track.id !== audio.selected()) await audio.select(track.id);
        if (resume.time > 0) await player.seek(resume.time);
        const captions = player.captions;
        if (captions && !controller.signal.aborted) {
          const match = (choice: ReturnType<typeof resumeState>['subtitle']) => choice
            ? captions.tracks.filter(item => item.label === choice.label)[choice.occurrence]?.id ?? -1 : -1;
          const primary = match(resume.subtitle), second = match(resume.secondary);
          try {
            if (captions.selected() !== primary) await captions.select(primary);
            if (second !== primary && captions.secondary && captions.secondary.selected() !== second)
              await captions.secondary.select(second);
            if (resume.secondaryDelay !== undefined) await captions.secondary?.delay(resume.secondaryDelay);
            if (resume.layout) await captions.setLayout?.(resume.layout);
          } catch (reason) { if (!controller.signal.aborted) setError(String(reason)); }
        }
      }
      if (!controller.signal.aborted) { setState(player.state()); setPhase('playing'); }
    } catch (reason) {
      if (controller.signal.aborted) return;
      setError({ failure: directPlaybackFailure(reason, !file) });
      void stop();
    }
  }
  async function toggle() {
    const player = session.current;
    if (!player) { await start(companion); return; }
    try {
      const current = player.state();
      if (current.ended) { await player.seek(0); await player.play(); }
      else if (current.paused) await player.play(); else await player.pause();
      if (session.current === player) setState(player.state());
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  }
  async function reopen(next: number, allAudioTracks = false) {
    const player = session.current;
    if (!player || !title) return;
    const source = title.companions[next];
    if (source || allAudioTracks) {
      if (!browserDecoderAvailable()) { setError(t('diagnostics:audioFailed')); return; }
      setLoadingAudioTracks(true); setError('');
      try { await loadPlaybackDecoder(); }
      catch (reason) {
        if (session.current === player) setError(reason instanceof Error ? reason.message : String(reason));
        return;
      } finally {
        if (session.current === player) setLoadingAudioTracks(false);
      }
      if (session.current !== player || operation.current?.signal.aborted) return;
    }
    const current = resumeState(player);
    const audio = player.audio;
    const previous = next === audioIndex ? undefined : {
      index: audioIndex, trackIndex: audio?.tracks.findIndex(item => item.id === audio.selected()) ?? -1,
      // Reopen the decoder when it supplied embedded tracks that the browser could not list.
      allTracks: !companion && !player.hasUnlistedAudioTracks && (audio?.tracks.length ?? 0) > 1,
    };
    const released = stop(), requested = selection.current;
    setImmersive(immersive); setPhase('opening'); setAudioIndex(next); setLoadingAudioTracks(true);
    await released;
    if (requested === selection.current) {
      await start(source, current, allAudioTracks, previous);
      if (requested === selection.current) setLoadingAudioTracks(false);
    }
  }
  function changeSource(next: number) {
    if (audioIndex === next || !title) return;
    if (session.current) return reopen(next);
    selection.current++; setAudioIndex(next);
  }
  async function changeTrack(change: () => Promise<void>) {
    const player = session.current;
    if (!player) return;
    setError('');
    try { await change(); if (session.current === player) setState(player.state()); }
    catch (reason) { if (session.current === player) setError(String(reason)); }
  }
  const { toggle: full, enterOnPlay } = useVideoFullscreen(stage, session.current, immersive, setImmersive);
  useEffect(() => {
    if (!libraryOpen && !reading && !file && networkStream && phase === 'idle' && !error) {
      void start();
    }
  }, [libraryOpen, reading, file, networkStream]);

  const documents = [...books.map((book, i) => ({
    key: 'book-' + i, file: book, title: book.webkitRelativePath || book.name,
    group: 'books' as const, open() { void stop(); setReading(book); },
  })), ...photos.items];
  const shellActions = {
    activeLocalLabel: activeMediaName ?? undefined,
    localError: error || undefined,
    onChooseFiles: () => picker.current?.click(),
    onOpenFolder: () => folder.current?.click(),
    onChoosePhotos: photos.open,
    onOpenStreamModal: () => setStreamModalOpen(true),
    onOpenLocalStage: () => setLibraryOpen(false),
  };

  return <ShellActionsProvider value={shellActions}><div className={'app' + (dragging ? ' dragging' : '')} onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={e => { e.preventDefault(); setDragging(false); void drop(e.dataTransfer); }}>
    {dragging && <div className="mm-drop-veil" aria-hidden="true"><Icon name="folder" size={36} /><strong>{t('home:quick')}</strong><span>{t('player:dropMedia')}</span></div>}
    <NetworkStreamModal open={streamModalOpen} onClose={() => setStreamModalOpen(false)} onPlay={stream => {
      cancelDrop(); explain([]); void stop(); setError(''); setReading(undefined); setTitles([]); setPrepared(undefined);
      setNetworkStream(stream); setLibraryOpen(false);
    }} />
    <header className="top mm-topbar" data-shell={libraryOpen} hidden={!!reading}>
      <BrandScopeCapsule
        scopeLabel={libraryOpen ? t('home:start') : t('home:localMedia')}
        inStartHub={libraryOpen && !connectOnEntry}
        inLocalMedia={!libraryOpen}
        onStartHub={() => { void stop(); setConnectOnEntry(false); setStartHubNonce(n => n + 1); setLibraryOpen(true); }}
        onLocalMedia={() => setLibraryOpen(false)}
      />
      <FileActions library={libraryOpen}
        stream={(file || networkStream) && !libraryOpen ? () => setStreamModalOpen(true) : undefined}
        folder={(file || networkStream) && !libraryOpen ? () => folder.current?.click() : undefined}
        files={(file || networkStream) && !libraryOpen ? () => picker.current?.click() : undefined}
        toggle={() => {
          if (!libraryOpen) { setConnectOnEntry(true); void stop(); }
          setLibraryOpen(!libraryOpen);
        }} />
    </header>
    {photos.controls}
    <input ref={picker} type="file" multiple accept={readerExtensions + ',' + photoTypes + ",video/*,audio/*,.mkv,.mka,.avi,.flv,.m2ts,.ssif,.ts,.dts,.truehd,.aac,.flac,.ac3,.eac3,.alac,.aiff,.m4b,.oga,.ogg,.opus,.vtt,.srt,.ttml,.dfxp,.smi,.sami,.ass,.ssa,.sup,.mks,.idx,.sub,.dvb,.dvbsub,.xml"} className="hidden"
      aria-label={t('player:mediaFiles')} onChange={e => { if (e.target.files) choose(e.target.files); e.target.value = ''; }} />
    <input type="file" ref={folder} multiple {...{ webkitdirectory: '' }} className="hidden" aria-label={t('player:mediaFolder')}
      onChange={e => { if (e.target.files) choose(e.target.files, true); e.target.value = ''; }} />
    <main>
      {scanning && <section className="file-notice" role="status">{t('player:readingFolder')}
        <button className="secondary" onClick={cancelDrop}>{t('common:cancel')}</button>
      </section>}
      {!reading && unmatched.length > 0 && <section className="file-notice" aria-label={t('player:unmatchedFiles')}>
        <details open={phase === 'idle'}>
          <summary>{t('player:unmatchedFiles')} ({unmatched.length})</summary>
          <ul>{unmatched.map(({ file, reason }, i) => <li key={i}>
            <bdi>{file.webkitRelativePath || file.name}</bdi> · {t(`player:${reason}` as const)}
          </li>)}</ul>
        </details>
        {libraryOpen && <div className="file-reselect">
          <button className="secondary" onClick={() => folder.current?.click()}>{t('player:openFolder')}</button>
          <button className="secondary" onClick={() => picker.current?.click()}>{t('player:chooseFiles')}</button>
        </div>}
        <button className="secondary" aria-label={t('common:close')} onClick={() => explain([])}><Icon name="close" /></button>
      </section>}
      {reading && <LocalReader file={reading} back={() => setReading(undefined)} />}
      <ServerLibrary foreground={libraryOpen && !reading} retainForReader={libraryOpen && !!reading}
        connectOnEntry={connectOnEntry} openStartHub={startHubNonce} files={() => setLibraryOpen(false)}
        localItems={[...titles.map(({ file }, i) => ({ key: 'media-' + i, file, title: file.webkitRelativePath || file.name,
            group: localAudio(file) ? 'songs' as const : 'videos' as const, open: () => { select(i); setLibraryOpen(false); } })),
          ...documents]} />
      {!libraryOpen && !reading && !file && !networkStream && <LocalPlaybackStart items={documents} />}
      {!libraryOpen && !reading && (file || networkStream) && <div className="content"><section className="now">
        <section className={'stage' + (inactive ? ' inactive' : '')} hidden={hideStage} ref={stage} data-recovery={failure && !hideStage || undefined}
          data-immersive={immersive || undefined} aria-label={t('player:mediaPlayer')} aria-busy={phase === 'opening'}>
          <div className="surface" ref={surface} />
          <PlayerPanels stage={stage} wake={wake} title={activeMediaName ?? ''} chapters={session.current?.chapters} audioOnly={audioOnly}
            exitImmersive={immersive ? full : undefined}
            exitPlayback={phase === 'playing' ? stop : undefined}
            quality={phase === 'playing' && session.current?.renditions && <DirectQuality renditions={session.current.renditions} />}
            playback={phase === 'playing' ? {
              hide: audioOnly ? wake : hide, state, levels: session.current?.levels, video: session.current?.video, immersive,
              cuePreview: session.current?.cuePreview,
              onToggle: () => void toggle(), onFull: full, onStop: stop,
              onNext: file && titles[index + 1] ? () => select(index + 1, true) : undefined,
              nextLabel: audioOnly ? t('library:nextTrack') : undefined,
              onPip: !audioOnly && pipAvailable ? () => {
                const owner = session.current;
                void owner?.pictureInPicture?.().catch(() => {
                  if (owner === session.current) setError(t('library:outputError'));
                });
              } : undefined,
              onSeek: time => {
                setState(previous => ({ ...previous, time }));
                void session.current?.seek(time).catch(reason => setError(String(reason)));
              },
            } : undefined}
            comments={phase === 'playing' && file && (!audioOnly || !!title?.commentFiles.length) && <DanmakuPanel stage={stage} media={file} sidecars={title!.commentFiles}
            maskSource={session.current?.maskSource}
            fingerprint={{ title: file.name.replace(/\.[^.]+$/, ''), fileName: file.name, durationSeconds: state.duration }}
            clock={() => session.current?.state()} levels={session.current?.levels} />}
            settings={session.current && <>
              <StatisticsPanel read={session.current.statistics} />
              <PlaybackOutput player={session.current} onError={reason => setError(String(reason))} />
            </>}
            effects={phase === 'playing' && <>
              <PlaybackFilterControls target={session.current?.filterTarget} />
              {!audioOnly && <VideoShaderControls target={session.current?.shaderTarget} />}
            </>}
            tracks={<>
              {!!title?.companions.length && <fieldset className="audio-options" disabled={phase === 'opening' || loadingAudioTracks}
                aria-busy={loadingAudioTracks}><legend>{t('player:audioSource')}</legend>
                <ChoiceMenu<number> label={t('player:audioSource')} hideLabel value={audioIndex}
                  choices={[{ value: -1, label: t('player:originalAudio') }, ...title.companions.map((item, i) => ({ value: i, label: item.input.name }))]}
                  onChange={next => void changeSource(next)} /></fieldset>}
              <AudioTracks audio={audio} select={changeTrack} delay={delay} onDelay={setDelay} disabled={phase === 'opening'}
                more={hasUnlistedAudio || (phase === 'opening' && loadingAudioTracks && !title?.companions.length)
                  ? { loading: loadingAudioTracks, open: () => void reopen(audioIndex, true) } : undefined} />
              {captions && <SubtitleTracks captions={captions} select={changeTrack} delay={subtitleDelay} onDelay={setSubtitleDelay} />}
            </>}
            renderQueue={titles.length > 1 ? close => <aside aria-label={t('player:queue')}><ol>{titles.map(({ file: item, companions, captions, commentFiles }, i) => <li key={i}>
              <button aria-current={i === index ? 'true' : undefined} aria-label={item.name} aria-describedby={'queue-details-' + i}
                title={item.webkitRelativePath || item.name} onClick={() => {
                  close();
                  if (i !== index) select(i, true);
                  else if (phase === 'idle' || state.paused) void toggle();
                }}>
                <span className="queue-icon">
                  <Icon name={localAudio(item) ? 'music' : 'film'} />
                  <span className="play-disc"><Icon name="play" size={16} /></span>
                </span>
                <span className="local-title"><bdi>{item.name}</bdi>
                  <span id={'queue-details-' + i}>
                  {item.webkitRelativePath && <small dir="auto">{item.webkitRelativePath.slice(0, -item.name.length - 1)}</small>}
                  {!!companions.length && <small>+{companions.length} {t('player:audioTracks')}</small>}
                  {!!captions.length && <small>+{captions.length} {t('player:subtitles')}</small>}
                  {!!commentFiles.length && <small>+{commentFiles.length} {t('player:commentFiles')}</small>}
                  </span>
                </span>
                {i === index && <Icon name="check" size={16} />}
              </button>
            </li>)}</ol></aside> : undefined} />
          {phase === 'opening' && <PlaybackPending cancel={stop} />}
          {phase === 'idle' && !failure && <button className="start play-disc" disabled={!!file && prepared?.file !== file}
            aria-label={t('player:start')} onClick={() => void toggle()}><Icon name="play" /></button>}
        </section>
        {failure ? <PlaybackErrorCard stage={stage} title={hideStage ? activeMediaName ?? undefined : undefined}
          code={failure} onRetry={() => void toggle()}
          details={file ? undefined : [[t('diagnostics:playMethod'), 'DirectPlay']]}>
          {file ? <button type="button" className="secondary" onClick={shellActions.onChooseFiles}>
            <Icon name="file" />{t('player:chooseFiles')}
          </button> : <button type="button" className="secondary" aria-haspopup="dialog" onClick={shellActions.onOpenStreamModal}>
            <Icon name="link" />{t('home:openNetworkUrl')}
          </button>}
        </PlaybackErrorCard> : error && <p role="alert" className="error">{error}</p>}</section>
        {!!documents.length && <LocalShelves items={documents} openPhotos={photos.open} />}
      </div>}
    </main>
  </div></ShellActionsProvider>;
}

// Tauri authorizes this stylesheet with a per-page nonce.
document.getElementById('app-theme')!.append(renderDesignTokenStylesheet('app'));

function updateDocumentLanguage() {
  const language = i18n.resolvedLanguage ?? i18n.language;
  document.documentElement.lang = language;
  document.documentElement.dir = textDirection(language);
}
updateDocumentLanguage();
i18n.on('languageChanged', updateDocumentLanguage);
// Local files can open before the library has loaded its saved UI preference.
void applyLocaleEnvironment({});

const root = createRoot(document.getElementById('root')!);
const native = '__TAURI_INTERNALS__' in window && new URLSearchParams(location.search).has('native');
// This document is application UI. Browsing content lives in separate
// WebViews. Let custom handlers run first and keep native text operations.
function shellContextMenu(event: MouseEvent) {
  if (event.defaultPrevented) return;
  const target = event.composedPath()[0];
  if (target instanceof Element && target.closest('input, textarea, [contenteditable]:not([contenteditable=false])')) return;
  const selection = document.getSelection();
  if (target instanceof Node && selection && !selection.isCollapsed && selection.containsNode(target, true)) return;
  event.preventDefault();
}
if (native) {
  document.addEventListener('contextmenu', shellContextMenu);
  if (import.meta.hot) import.meta.hot.dispose(() => document.removeEventListener('contextmenu', shellContextMenu));
}
const disconnectBack = connectBackNavigation(native);
const disconnectGamepad = connectGamepadNavigation();
const mobile = native && new URLSearchParams(location.search).has('mobile');
const disconnectAppearance = connectWindowAppearance(mobile ? async args => {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke('host_navigation', args);
} : undefined);
if (import.meta.hot) import.meta.hot.dispose(() => { disconnectBack(); disconnectGamepad(); disconnectAppearance(); });
if (native) {
  void Promise.all([import('./native-player'), import('./window-caption')]).then(([{ NativePlayerApp }, { WindowCaption }]) => {
    root.render(<DevicePreferences><NativePlayerApp /><WindowCaption /></DevicePreferences>);
    if (!mobile) void connectDesktopClose(() => root.unmount()).catch(() => {});
  });
} else {
  root.render(<DevicePreferences><PlayerApp /></DevicePreferences>);
}
if (!native && import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(error => console.error('Offline player registration failed', error));
}
