import { useMessages } from '@mediamanager/i18n/react';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Icon, Transport, type TransportState } from './transport';
import { StatisticsPanel, type PlaybackStatistics } from './playback-statistics';

interface Status extends TransportState { title: string | null; immersiveAvailable?: boolean; notice?: string }

async function readStatistics(): Promise<PlaybackStatistics> {
  const { output, ...details } = await invoke<Omit<PlaybackStatistics, 'pipeline'> & { output: string | null }>('playback_statistics');
  return { ...details, pipeline: output ? 'libmpv · ' + output : 'libmpv' };
}

export function NativePlayerApp() {
  const t = useMessages();
  const [state, setState] = useState<Status>({ title: null, time: 0, duration: 0, paused: true, ended: false });
  const [error, setError] = useState(''), [immersive, setImmersive] = useState(false), [inactive, setInactive] = useState(false);
  const [projection, setProjection] = useState('flat'), [packing, setPacking] = useState('mono'), [swapEyes, setSwapEyes] = useState(false);
  const [widthMetres, setWidthMetres] = useState(2.4), [distanceMetres, setDistanceMetres] = useState(2);
  const [arcDegrees, setArcDegrees] = useState(70);
  const [surroundings, setSurroundings] = useState(false);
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
    {state.title && <div className="native-statistics"><StatisticsPanel read={readStatistics} />
      {state.immersiveAvailable && <details className="headset-options">
        <summary>{t('vr:headsetPlayback')}</summary>
        <ChoiceMenu<string> label={t('vr:screen')} value={projection} onChange={setProjection} choices={[
            { value: 'flat', label: t('vr:flat') },
            { value: 'cylinder', label: t('vr:curved') },
            { value: '180', label: t('vr:panorama180') },
            { value: '360', label: t('vr:panorama360') },
          ]} />
        <ChoiceMenu<string> label={t('vr:stereoLayout')} value={packing} onChange={setPacking} choices={[
            { value: 'mono', label: t('vr:mono') },
            { value: 'full-sbs', label: t('vr:fullSideBySide') },
            { value: 'half-sbs', label: t('vr:halfSideBySide') },
            { value: 'full-tab', label: t('vr:fullTopBottom') },
            { value: 'half-tab', label: t('vr:halfTopBottom') },
          ]} />
        {packing !== 'mono' && <SettingSwitch label={t('vr:swapEyes')} checked={swapEyes} onChange={setSwapEyes} />}
        {(projection === 'flat' || projection === 'cylinder') && <>
          <label>{t('vr:screenWidth')} <input type="range" min="0.6" max="6" step="0.1" value={widthMetres}
            aria-valuetext={t('vr:metres', { value: widthMetres.toFixed(1) })} onChange={e => setWidthMetres(e.target.valueAsNumber)} />
            <output>{t('vr:shortMetres', { value: widthMetres.toFixed(1) })}</output></label>
          <label>{t('vr:viewingDistance')} <input type="range" min="0.5" max="6" step="0.1" value={distanceMetres}
            aria-valuetext={t('vr:metres', { value: distanceMetres.toFixed(1) })} onChange={e => setDistanceMetres(e.target.valueAsNumber)} />
            <output>{t('vr:shortMetres', { value: distanceMetres.toFixed(1) })}</output></label>
        </>}
        {projection === 'cylinder' && <label>{t('vr:screenArc')} <input type="range" min="20" max="160" step="1" value={arcDegrees}
          aria-valuetext={t('vr:degrees', { value: arcDegrees })} onChange={e => setArcDegrees(e.target.valueAsNumber)} />
          <output>{t('vr:shortDegrees', { value: arcDegrees })}</output></label>}
        <SettingSwitch label={t('vr:showSurroundings')} checked={surroundings} onChange={setSurroundings} />
        <p>{t('vr:backgroundControls')}</p>
        <button className="secondary" onClick={() => void command('enter_immersive', {
          projection, packing, swapEyes, widthMetres, distanceMetres, arcDegrees, surroundings,
        })}>{t('vr:enterView')}</button>
      </details>}
    </div>}
    {state.title && <Transport state={state} immersive={immersive} onToggle={() => void toggle()}
      onSeek={seconds => void command('seek', { seconds })} onFull={() => void full(!immersive)} onStop={() => void command('stop')} />}
    {(error || state.notice) && <p className="native-error" role="alert">{error || state.notice}</p>}
  </main>;
}
