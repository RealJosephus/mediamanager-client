import { i18n, textDirection } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import { groupLocalMedia } from '@mediamanager/libmedia-custom/local-library';
import type { AssociatedAudioFile } from '@mediamanager/libmedia-custom/companion-audio';
import { audioTrackLabel, loadPlaybackDecoder, playFile, type FilePlayback } from './file-player';
import { Icon, Transport, useIdleControls } from './transport';
import { StatisticsPanel } from './playback-statistics';
import { ChoiceMenu } from './selection-controls';
import { ServerLibrary } from './server-library';
import './player.css';

type Probe = Awaited<ReturnType<typeof inspectLocalMedia>>;
type PreviousAudioSource = { index: number; trackIndex: number; allTracks: boolean };
const empty = { time: 0, duration: 0, paused: true, ended: false };

function resumeState(player: FilePlayback) {
  const tracks = player.captions?.tracks ?? [];
  const id = player.captions?.selected();
  const track = tracks.find(item => item.id === id);
  // A new playback route assigns its own stream IDs. Keep equally named tracks in menu order.
  const subtitle = track && { label: track.label, occurrence: tracks.filter(item => item.label === track.label).indexOf(track) };
  return { ...player.state(), subtitle };
}

function PlayerApp() {
  const t = useMessages();
  const picker = useRef<HTMLInputElement>(null), surface = useRef<HTMLDivElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const session = useRef<FilePlayback | null>(null), operation = useRef<AbortController | null>(null);
  const selection = useRef(0);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [titles, setTitles] = useState<ReturnType<typeof groupLocalMedia>>([]), [index, setIndex] = useState(0);
  const [audioIndex, setAudioIndex] = useState(0), [delay, setDelay] = useState(0);
  const [loadingAudioTracks, setLoadingAudioTracks] = useState(false);
  const [subtitleDelay, setSubtitleDelay] = useState(0);
  const [prepared, setPrepared] = useState<{ file: File; probe: Probe }>(), [state, setState] = useState(empty);
  const [phase, setPhase] = useState<'idle' | 'opening' | 'playing'>('idle'), [error, setError] = useState('');
  const [dragging, setDragging] = useState(false), [immersive, setImmersive] = useState(false);
  const title = titles[index], file = title?.file, companion = title?.companions[audioIndex];
  const { stage, inactive } = useIdleControls(phase === 'playing' && !state.paused && !state.ended ? file?.name : null);
  const audio = session.current?.audio;
  const audioTracks = audio?.tracks ?? [];
  const showAudioMenu = audio && (audioTracks.length > 1 || Boolean(audio.delay));
  const hasUnlistedAudio = session.current?.hasUnlistedAudioTracks?.();
  const captions = session.current?.captions;
  function stop() {
    selection.current++;
    operation.current?.abort(); operation.current = null;
    const previous = session.current; session.current = null;
    setPhase('idle'); setImmersive(false); setLoadingAudioTracks(false); setState(empty);
    return previous?.destroy().catch(e => setError(String(e)));
  }
  function choose(items: FileList | File[], directory = false) {
    const selected = groupLocalMedia([...items], directory);
    if (!selected.length) {
      if (directory || items.length) setError(t(directory ? 'player:emptyFolder' : 'player:subtitlesWithoutVideo'));
      return;
    }
    void stop(); setLibraryOpen(false); setPrepared(undefined); setError(''); setTitles(selected); setIndex(0); setAudioIndex(0); setDelay(0); setSubtitleDelay(0);
  }
  function select(next: number) {
    if (next === index) return;
    void stop(); setPrepared(undefined); setError(''); setIndex(next); setAudioIndex(0); setDelay(0); setSubtitleDelay(0);
  }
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
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setImmersive(false); };
    addEventListener('keydown', escape);
    return () => { removeEventListener('keydown', escape); operation.current?.abort(); void session.current?.destroy(); };
  }, []);

  async function start(source?: AssociatedAudioFile<File>, resume?: ReturnType<typeof resumeState>, allAudioTracks = false,
    previous?: PreviousAudioSource) {
    const container = surface.current, frame = stage.current;
    if (!file || prepared?.file !== file || !container || !frame) return;
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller; setError(''); setPhase('opening');
    try {
      const open = (audio: AssociatedAudioFile<File> | undefined, allTracks: boolean) =>
        playFile(container, frame, file, prepared.probe, controller.signal,
          message => { if (!controller.signal.aborted) setError(message); }, audio, title?.captions, allTracks);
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
      player.audio?.delay?.(delay);
      await player.captions?.delay(subtitleDelay);
      if (resume) {
        if (resume.paused) await player.pause();
        const audio = player.audio, track = audio?.tracks[restoreTrack];
        if (audio && track && track.id !== audio.selected()) await audio.select(track.id);
        if (resume.time > 0) await player.seek(resume.time);
        const captions = player.captions, subtitle = resume.subtitle;
        if (captions && !controller.signal.aborted) {
          const track = subtitle && captions.tracks.filter(item => item.label === subtitle.label)[subtitle.occurrence];
          const id = track?.id ?? -1;
          if (captions.selected() !== id) await captions.select(id).catch(reason => {
            if (!controller.signal.aborted) setError(String(reason));
          });
        }
      }
      if (!controller.signal.aborted) { setState(player.state()); setPhase('playing'); }
    } catch (reason) {
      if (controller.signal.aborted) return;
      void stop(); setError(reason instanceof Error ? reason.message : String(reason));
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
    setPhase('opening'); setAudioIndex(next);
    await released;
    if (requested === selection.current) await start(source, current, allAudioTracks, previous);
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
  function full() {
    if (!session.current) return;
    session.current.setImmersive(!immersive); setImmersive(!immersive);
  }
  return <div className={'app' + (dragging ? ' dragging' : '')} onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={e => { e.preventDefault(); setDragging(false); choose(e.dataTransfer.files); }}>
    <header className="top"><div className="brand"><img src="./app-icon.svg" alt="" />MediaManager</div>
      <div className="file-actions"><button className="secondary" onClick={() => {
        if (!libraryOpen) void stop();
        setLibraryOpen(!libraryOpen);
      }}>{t(libraryOpen ? 'player:localPlayback' : 'library:library')}</button>
        {file && !libraryOpen && <><button className="secondary" onClick={() => folder.current?.click()}>{t('player:openFolder')}</button>
          <button className="secondary" onClick={() => picker.current?.click()}><Icon name="folder" />{t('player:openFiles')}</button></>}</div></header>
    <input ref={picker} type="file" multiple accept="video/*,audio/*,.mkv,.mka,.avi,.flv,.m2ts,.ts,.dts,.truehd,.aac,.m4b,.oga,.ogg,.opus,.vtt,.srt,.ass,.ssa,.sup,.mks,.idx,.sub" className="hidden"
      aria-label={t('player:mediaFiles')} onChange={e => { if (e.target.files) choose(e.target.files); e.target.value = ''; }} />
    <input type="file" ref={folder} multiple {...{ webkitdirectory: '' }} className="hidden" aria-label={t('player:mediaFolder')}
      onChange={e => { if (e.target.files) choose(e.target.files, true); e.target.value = ''; }} />
    <main>
      {libraryOpen && <ServerLibrary />}
      {!libraryOpen && !file && <section className="empty">
        <div className="empty-symbol"><Icon name="film" /></div>
        <h1>{t('player:localPlayback')}</h1>
        <p>{t('player:dropMedia')}</p>
        <button className="primary" onClick={() => picker.current?.click()}><Icon name="folder" />{t('player:chooseFiles')}</button>
        <button className="secondary folder-action" onClick={() => folder.current?.click()}>{t('player:openFolder')}</button>
        {error && <p role="alert" className="error">{error}</p>}
      </section>}
      {!libraryOpen && file && <div className="content"><section className="now"><h1>{file.name}</h1>
        <section className={'stage' + (inactive ? ' inactive' : '')} ref={stage} aria-label={t('player:mediaPlayer')}>
          <div className="surface" ref={surface} />
          {phase !== 'playing' && <button className="start" disabled={phase === 'opening' || prepared?.file !== file}
            aria-label={phase === 'opening' ? t('player:opening') : t('player:start')} onClick={() => void toggle()}><Icon name="play" /></button>}
          {phase === 'playing' && <Transport state={state} video={session.current?.video} chapters={session.current?.chapters}
            immersive={immersive} onToggle={() => void toggle()} onFull={full} onStop={stop}
            onSeek={time => {
              setState(previous => ({ ...previous, time }));
              void session.current?.seek(time).catch(reason => setError(String(reason)));
            }} />}
          {session.current && <StatisticsPanel read={session.current.statistics} />}
        </section>
        {(session.current?.systemFullscreen || session.current?.pictureInPicture) && <fieldset className="audio-options"><legend>{t('player:output')}</legend>
          {session.current?.systemFullscreen && <button onClick={() => void session.current?.systemFullscreen?.().catch(reason => setError(String(reason)))}>
            {t('player:systemFullscreen')}</button>}
          {session.current?.pictureInPicture && <button onClick={() => void session.current?.pictureInPicture?.().catch(reason => setError(String(reason)))}>
            {t('player:pictureInPicture')}</button>}</fieldset>}
        {!!title.companions.length && <fieldset className="audio-options" disabled={phase === 'opening' || loadingAudioTracks}
          aria-busy={loadingAudioTracks}><legend>{t('player:audioSource')}</legend>
          <ChoiceMenu<number> label={t('player:audioSource')} hideLabel value={audioIndex}
            choices={[{ value: -1, label: t('player:originalAudio') }, ...title.companions.map((item, i) => ({ value: i, label: item.input.name }))]}
            onChange={next => void changeSource(next)} /></fieldset>}
        {captions && <fieldset className="audio-options"><legend>{t('player:subtitles')}</legend>
          <ChoiceMenu<number> label={t('player:subtitleTrack')} hideLabel value={captions.selected()}
            choices={[{ value: -1, label: t('common:off') }, ...captions.tracks.map(track => ({ value: track.id, label: track.label }))]}
            onChange={next => void changeTrack(() => captions.select(next))} />
          <label>{t('player:subtitleDelay')}<input type="number" step="1" value={subtitleDelay} onChange={e => {
            const value = e.currentTarget.valueAsNumber;
            if (Number.isFinite(value)) {
              setSubtitleDelay(value);
              void Promise.resolve(captions.delay(value)).catch(reason => setError(String(reason)));
            }
          }} /></label></fieldset>}
        {(hasUnlistedAudio || showAudioMenu) && <fieldset className="audio-options" disabled={phase === 'opening'}><legend>{t('player:audioTracks')}</legend>
          {showAudioMenu && <ChoiceMenu<number> label={t('player:audioTrack')} hideLabel value={audio.selected()}
            choices={audioTracks.map(track => ({ value: track.id, label: audioTrackLabel(track) }))}
            onChange={next => void changeTrack(() => audio.select(next))} />}
          {hasUnlistedAudio && <button disabled={loadingAudioTracks} aria-busy={loadingAudioTracks}
            onClick={() => void reopen(audioIndex, true)}>{t('player:showAllAudioTracks')}</button>}
          {audio?.delay && <label>{t('player:audioDelay')}<input type="number" step="1" value={delay} onChange={e => {
            const value = e.currentTarget.valueAsNumber;
            if (Number.isFinite(value)) { audio.delay?.(value); setDelay(value); }
          }} /></label>}</fieldset>}
        {error && <p role="alert" className="error">{error}</p>}</section>
        <aside aria-label={t('player:queue')}><h2>{t('player:queue')}</h2><ol>{titles.map(({ file: item }, i) => <li key={i}>
          <button aria-current={i === index ? 'true' : undefined} onClick={() => select(i)}>
            <Icon name={i === index ? 'play' : 'film'} /><span>{item.name}</span></button>
        </li>)}</ol></aside></div>}
    </main>
  </div>;
}

function updateDocumentLanguage() {
  const language = i18n.resolvedLanguage ?? i18n.language;
  document.documentElement.lang = language;
  document.documentElement.dir = textDirection(language);
}
updateDocumentLanguage();
i18n.on('languageChanged', updateDocumentLanguage);

const root = createRoot(document.getElementById('root')!);
const native = '__TAURI_INTERNALS__' in window && new URLSearchParams(location.search).has('native');
if (native) {
  void import('./native-player').then(({ NativePlayerApp }) => root.render(<NativePlayerApp />));
} else {
  root.render(<PlayerApp />);
}
if (!native && import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(error => console.error('Offline player registration failed', error));
}
