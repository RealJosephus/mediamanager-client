import { useMessages } from '@mediamanager/i18n/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Icon, Transport, type TransportState } from './transport';
import { StatisticsPanel, type PlaybackStatistics } from './playback-statistics';

interface Status extends TransportState { title: string | null }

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
    const events = ['pointermove', 'pointerdown', 'keydown', 'focusin'];
    events.forEach(event => node.addEventListener(event, show));
    show();
    return () => { clearTimeout(timer); events.forEach(event => node.removeEventListener(event, show)); };
  }, [state.title, state.paused, state.ended]);

  async function command(name: string, args?: Record<string, unknown>) {
    try { setError(''); await invoke(name, args); setState(await invoke<Status>('playback_status')); }
    catch (reason) { setError(String(reason)); }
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
    {state.title && <div className="native-statistics"><StatisticsPanel read={readStatistics} /></div>}
    {state.title && <Transport state={state} immersive={immersive} onToggle={() => void toggle()}
      onSeek={seconds => void command('seek', { seconds })} onFull={() => void full(!immersive)} onStop={() => void command('stop')} />}
    {error && <p className="native-error" role="alert">{error}</p>}
  </main>;
}
