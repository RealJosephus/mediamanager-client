import { useMessages } from '@mediamanager/i18n/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Icon, Transport, type TransportState } from './transport';
import { StatisticsPanel, type PlaybackStatistics } from './playback-statistics';
import { HeadsetOptions } from './headset-options';
import type { SavedHeadsetLayout } from './headset-layout';

interface Status extends TransportState {
  title: string | null; immersiveAvailable?: boolean; pictureInPictureAvailable?: boolean; notice?: string; documentRevision?: number;
  stereoMode?: string; projectionMode?: string; displayAspect?: number; hasSubtitles?: boolean; savedLayout?: SavedHeadsetLayout; layoutPending?: boolean;
}

async function readStatistics(): Promise<PlaybackStatistics> {
  const { output, ...details } = await invoke<Omit<PlaybackStatistics, 'pipeline'> & { output: string | null }>('playback_statistics');
  return { ...details, pipeline: output ? 'libmpv · ' + output : 'libmpv' };
}

export function NativePlayerApp() {
  const t = useMessages();
  const [state, setState] = useState<Status>({ title: null, time: 0, duration: 0, paused: true, ended: false });
  const [error, setError] = useState(''), [immersive, setImmersive] = useState(false), [inactive, setInactive] = useState(false);
  const stage = useRef<HTMLElement>(null);
  useEffect(() => {
    let active = true;
    let timer: number;
    const poll = async () => {
      try { const next = await invoke<Status>('playback_status'); if (active) setState(next); }
      catch (reason) { if (active) setError(String(reason)); }
      if (active) timer = window.setTimeout(poll, 200);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, []);

  useEffect(() => {
    if (!stage.current || !state.title || state.paused || state.ended) { setInactive(false); return; }
    const node = stage.current;
    let timer: number;
    const show = () => { clearTimeout(timer); setInactive(false); timer = window.setTimeout(() => setInactive(true), 3000); };
    // On touch, keep the hit target stable until the browser has dispatched the tap's click.
    const pointer = (event: PointerEvent) => { if (event.pointerType !== 'touch') show(); };
    const events = ['click', 'keydown', 'focusin'];
    node.addEventListener('pointermove', pointer);
    node.addEventListener('pointerdown', pointer);
    events.forEach(event => node.addEventListener(event, show));
    show();
    return () => {
      clearTimeout(timer);
      node.removeEventListener('pointermove', pointer);
      node.removeEventListener('pointerdown', pointer);
      events.forEach(event => node.removeEventListener(event, show));
    };
  }, [state.title, state.paused, state.ended]);

  async function command(name: string, args?: Record<string, unknown>) {
    try { setError(''); await invoke(name, args); setState(await invoke<Status>('playback_status')); return true; }
    catch (reason) { setError(String(reason)); return false; }
  }
  async function toggle() {
    if (state.ended) await command('seek', { seconds: 0 });
    await command('set_paused', { paused: !state.paused && !state.ended });
  }
  const full = useCallback(async (enabled: boolean) => {
    try { await invoke('fullscreen', { enabled }); setImmersive(enabled); }
    catch (reason) { setError(String(reason)); }
  }, []);
  useEffect(() => {
    if (!immersive) return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') void full(false); };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [immersive, full]);
  return <main className={'native-stage' + (inactive ? ' inactive' : '')} ref={stage} aria-label={t('player:mediaPlayer')}>
    <header className="native-header">
      {state.title && <h1>{state.title}</h1>}
      <button className="secondary" onClick={() => void command('choose_file')}><Icon name="folder" />{t('player:openFile')}</button>
    </header>
    {state.title && <div className="native-statistics"><StatisticsPanel read={readStatistics} />
      {state.pictureInPictureAvailable && <button className="secondary" onClick={() => void command('picture_in_picture')}>
        {t('player:pictureInPicture')}</button>}
      {state.immersiveAvailable && <HeadsetOptions key={state.documentRevision ?? state.title}
        title={state.title} stereoMode={state.stereoMode} projectionMode={state.projectionMode} displayAspect={state.displayAspect} hasSubtitles={state.hasSubtitles}
        saved={state.savedLayout} loading={state.layoutPending}
        save={layout => command('save_headset_layout', { documentRevision: state.documentRevision, layout })}
        enter={args => void command('enter_immersive', { ...args, documentRevision: state.documentRevision })} />}
    </div>}
    {state.title && <Transport state={state} immersive={immersive} onToggle={() => void toggle()}
      onSeek={seconds => void command('seek', { seconds })} onFull={() => void full(!immersive)} onStop={() => void command('stop')} />}
    {(error || state.notice) && <p className="native-error" role="alert">{error || state.notice}</p>}
  </main>;
}
