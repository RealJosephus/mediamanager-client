import { i18n, textDirection } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { inspectLocalMedia } from '@mediamanager/libmedia-custom/local-media';
import { playFile, type FilePlayback } from './file-player';
import './player.css';

type IconName = 'folder' | 'play' | 'pause' | 'expand' | 'close' | 'film';
function Icon({ name }: { name: IconName }) {
  const paths = { folder: 'M3 7V5h6l2 2h10v12H3z', play: 'm8 5 11 7-11 7z', pause: 'M8 5v14M16 5v14',
    expand: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5', close: 'm6 6 12 12M18 6 6 18',
    film: 'M3 5h18v14H3zM7 5v14M17 5v14M3 9h4m-4 6h4m10-6h4m-4 6h4' };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
function clock(seconds: number) {
  if (!Number.isFinite(seconds)) return '–:––';
  const value = Math.max(0, Math.floor(seconds)), hours = Math.floor(value / 3600);
  return (hours ? hours + ':' : '') + String(Math.floor(value / 60) % 60).padStart(hours ? 2 : 1, '0') + ':' + String(value % 60).padStart(2, '0');
}
type Probe = Awaited<ReturnType<typeof inspectLocalMedia>>;
const empty = { time: 0, duration: 0, paused: true, ended: false };

function PlayerApp() {
  const t = useMessages();
  const picker = useRef<HTMLInputElement>(null), surface = useRef<HTMLDivElement>(null), stage = useRef<HTMLElement>(null);
  const session = useRef<FilePlayback | null>(null), operation = useRef<AbortController | null>(null);
  const [files, setFiles] = useState<File[]>([]), [index, setIndex] = useState(0);
  const [prepared, setPrepared] = useState<{ file: File; probe: Probe }>(), [state, setState] = useState(empty);
  const [phase, setPhase] = useState<'idle' | 'opening' | 'playing'>('idle'), [error, setError] = useState('');
  const [dragging, setDragging] = useState(false), [immersive, setImmersive] = useState(false);
  const [inactive, setInactive] = useState(false);
  const file = files[index];
  function stop() {
    operation.current?.abort(); operation.current = null;
    const previous = session.current; session.current = null;
    if (previous) void previous.destroy().catch(e => setError(String(e)));
    setPhase('idle'); setImmersive(false); setState(empty);
  }
  function choose(items: FileList | File[]) {
    const selected = [...items];
    if (!selected.length) return;
    stop(); setPrepared(undefined); setError(''); setFiles(selected); setIndex(0);
  }
  function select(next: number) {
    if (next === index) return;
    stop(); setPrepared(undefined); setError(''); setIndex(next);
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
    const node = stage.current;
    if (!node || phase !== 'playing' || state.paused) { setInactive(false); return; }
    let timer: number;
    const reveal = () => { setInactive(false); clearTimeout(timer); timer = window.setTimeout(() => setInactive(true), 3000); };
    const events = ['pointermove', 'pointerdown', 'keydown', 'focusin'];
    for (const event of events) node.addEventListener(event, reveal);
    reveal();
    return () => { clearTimeout(timer); for (const event of events) node.removeEventListener(event, reveal); };
  }, [phase, state.paused]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setImmersive(false); };
    addEventListener('keydown', escape);
    return () => { removeEventListener('keydown', escape); operation.current?.abort(); void session.current?.destroy(); };
  }, []);

  async function toggle() {
    if (!file || prepared?.file !== file || !surface.current || !stage.current) return;
    try {
      if (session.current) {
        const player = session.current, current = player.state();
        if (current.ended) { await player.seek(0); await player.play(); }
        else if (current.paused) await player.play(); else await player.pause();
        if (session.current === player) setState(player.state());
      } else {
        if (operation.current) return;
        const controller = new AbortController();
        operation.current = controller; setError(''); setPhase('opening');
        try {
          const player = await playFile(surface.current, stage.current, file, prepared.probe, controller.signal,
            message => { if (!controller.signal.aborted) setError(message); });
          if (controller.signal.aborted) { await player.destroy(); return; }
          session.current = player; setState(player.state()); setPhase('playing');
        } catch (reason) {
          if (controller.signal.aborted) return;
          operation.current = null; setPhase('idle'); throw reason;
        }
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  }
  function full() {
    if (!session.current) return;
    session.current.setImmersive(!immersive); setImmersive(!immersive);
  }
  const playLabel = state.ended ? t('common:replay') : state.paused ? t('common:play') : t('common:pause');
  return <div className={'app' + (dragging ? ' dragging' : '')} onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={e => { e.preventDefault(); setDragging(false); choose(e.dataTransfer.files); }}>
    <header className="top"><div className="brand"><img src="./app-icon.svg" alt="" />MediaManager</div>
      {file && <button className="secondary" onClick={() => picker.current?.click()}><Icon name="folder" />{t('player:openFiles')}</button>}</header>
    <input ref={picker} type="file" multiple accept="video/*,audio/*,.mkv,.mka,.avi,.flv,.m2ts,.ts,.dts,.truehd" className="hidden"
      aria-label={t('player:mediaFiles')} onChange={e => { if (e.target.files) choose(e.target.files); e.target.value = ''; }} />
    <main>
      {!file && <section className="empty">
        <div className="empty-symbol"><Icon name="film" /></div>
        <h1>{t('player:localPlayback')}</h1>
        <p>{t('player:dropMedia')}</p>
        <button className="primary" onClick={() => picker.current?.click()}><Icon name="folder" />{t('player:chooseFiles')}</button>
      </section>}
      {file && <div className="content"><section className="now"><h1>{file.name}</h1>
        <section className={'stage' + (inactive ? ' inactive' : '')} ref={stage} aria-label={t('player:mediaPlayer')}>
          <div className="surface" ref={surface} />
          {phase !== 'playing' && <button className="start" disabled={phase === 'opening' || prepared?.file !== file}
            aria-label={phase === 'opening' ? t('player:opening') : t('player:start')} onClick={() => void toggle()}><Icon name="play" /></button>}
          {phase === 'playing' && <div className="controls">
            <button aria-label={playLabel} onClick={() => void toggle()}><Icon name={state.paused ? 'play' : 'pause'} /></button>
            <span className="time">{clock(state.time)}</span>
            <input aria-label={t('player:seek')} type="range" min="0" max={Number.isFinite(state.duration) ? state.duration : 0} step="0.05"
              value={state.time} onChange={e => { const time = e.currentTarget.valueAsNumber; setState(previous => ({ ...previous, time }));
                void session.current?.seek(time).catch(reason => setError(String(reason))); }} />
            <span className="time">{clock(state.duration)}</span>
            <button aria-label={immersive ? t('player:exitImmersive') : t('player:enterImmersive')} onClick={full}><Icon name="expand" /></button>
            <button aria-label={t('player:stop')} onClick={stop}><Icon name="close" /></button>
          </div>}
        </section>{error && <p role="alert" className="error">{error}</p>}</section>
        <aside aria-label={t('player:queue')}><h2>{t('player:queue')}</h2><ol>{files.map((item, i) => <li key={i}>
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

createRoot(document.getElementById('root')!).render(<PlayerApp />);
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(error => console.error('Offline player registration failed', error));
}
