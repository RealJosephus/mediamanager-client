import { useMessages } from '@mediamanager/i18n/react';
import { useState } from 'react';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { circularLensDegrees, detectHeadsetLayout, packings as packingOptions, screens as screenOptions, type Packing, type SavedHeadsetLayout, type Screen } from './headset-layout';

export function HeadsetOptions({ title, stereoMode, projectionMode, displayAspect, hasSubtitles, saved, loading, save, enter }: {
  title: string; stereoMode?: string; projectionMode?: string; displayAspect?: number; hasSubtitles?: boolean; saved?: SavedHeadsetLayout; loading?: boolean;
  save(layout: SavedHeadsetLayout | null): Promise<boolean>; enter(options: Record<string, unknown>): void;
}) {
  const t = useMessages();
  const screens = screenOptions.map(item => ({ ...item, label: t(item.label) }));
  const packings = packingOptions.map(item => ({ ...item, label: t(item.label) }));
  const [screenChoice, setScreenChoice] = useState<Screen | 'auto'>('auto');
  const [packingChoice, setPackingChoice] = useState<Packing | 'auto'>('auto');
  const [eyeChoice, setEyeChoice] = useState<boolean>();
  const detected = detectHeadsetLayout(title, stereoMode, projectionMode, saved, displayAspect);
  const views = stereoMode === 'mv-hevc-left-right' || stereoMode === 'mv-hevc-right-left';
  const packingChoices = views ? [{ value: 'mono', label: t('vr:primaryEye') }, { value: 'full-sbs', label: t('vr:bothEyes') }] as const : packings;
  const projection = screenChoice === 'auto' ? detected.projection : screenChoice;
  const packing = packingChoice === 'auto' ? detected.packing : packingChoice;
  const swapEyes = packing !== 'mono' && (eyeChoice ?? detected.swapEyes);
  const [widthMetres, setWidthMetres] = useState(2.4), [distanceMetres, setDistanceMetres] = useState(2);
  const [arcDegrees, setArcDegrees] = useState(70);
  const [lensChoice, setLensDegrees] = useState<number>();
  const lensDegrees = lensChoice ?? circularLensDegrees(title) ?? saved?.lensDegrees ?? 180;
  const [convergenceChoice, setConvergenceDegrees] = useState<number>();
  const convergenceDegrees = convergenceChoice ?? saved?.convergenceDegrees ?? 0;
  const [saving, setSaving] = useState(false);
  const layout: SavedHeadsetLayout | null = projection && packing ? {
    projection, packing, swapEyes, lensDegrees: projection === 'fisheye' ? lensDegrees : undefined,
    convergenceDegrees: packing === 'mono' ? 0 : convergenceDegrees,
  } : null;
  async function persist(value: SavedHeadsetLayout | null) {
    setSaving(true);
    try {
      if (await save(value) && !value) {
        setScreenChoice('auto'); setPackingChoice('auto'); setEyeChoice(undefined);
        setLensDegrees(undefined); setConvergenceDegrees(undefined);
      }
    } finally { setSaving(false); }
  }
  const [subtitles, setSubtitles] = useState(true);
  const [subtitleDistance, setSubtitleDistance] = useState(2);
  const [surroundings, setSurroundings] = useState(false);
  return <details className="headset-options">
    <summary>{t('vr:headsetPlayback')}</summary>
    <ChoiceMenu<Screen | 'auto'> label={t('vr:screen')} value={screenChoice} onChange={setScreenChoice} choices={[
      { value: 'auto', label: t('vr:automaticLayout', { layout: screens.find(item => item.value === detected.projection)?.label ?? (t('vr:unsupportedProjection', { projection: projectionMode ?? '' })) }) }, ...screens]} />
    <ChoiceMenu<Packing | 'auto'> label={t('vr:stereoLayout')} value={packingChoice} onChange={setPackingChoice} choices={[
      { value: 'auto', label: t('vr:automaticLayout', { layout: views ? 'MV-HEVC' : packings.find(item => item.value === detected.packing)?.label ?? t('vr:unsupportedLayout') }) },
      ...packingChoices]} />
    {packing && packing !== 'mono' && <>
      <SettingSwitch label={t('vr:swapEyes')} checked={swapEyes} onChange={setEyeChoice} />
      <label>{t('vr:stereoConvergence')} <input type="range" min="-2" max="2" step="0.1" value={convergenceDegrees}
        aria-valuetext={t('vr:degrees', { value: convergenceDegrees.toFixed(1) })} onChange={e => setConvergenceDegrees(e.target.valueAsNumber)} />
        <output>{t('vr:shortDegrees', { value: convergenceDegrees.toFixed(1) })}</output></label>
    </>}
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
    {projection === 'fisheye' && <label>{t('vr:lensField')} <input type="range" min="180" max="220" step="1" value={lensDegrees}
      aria-valuetext={t('vr:degrees', { value: lensDegrees })} onChange={e => setLensDegrees(e.target.valueAsNumber)} />
      <output>{t('vr:shortDegrees', { value: lensDegrees })}</output></label>}
    {hasSubtitles && <>
      <SettingSwitch label={t('vr:showSubtitles')} checked={subtitles} onChange={setSubtitles} />
      {subtitles && <label>{t('vr:subtitleDistance')} <input type="range" min="0.5" max="6" step="0.1" value={subtitleDistance}
        aria-valuetext={t('vr:metres', { value: subtitleDistance.toFixed(1) })} onChange={e => setSubtitleDistance(e.target.valueAsNumber)} />
        <output>{t('vr:shortMetres', { value: subtitleDistance.toFixed(1) })}</output></label>}
    </>}
    <SettingSwitch label={t('vr:showSurroundings')} checked={surroundings} onChange={setSurroundings} />
    <button className="secondary" disabled={!layout || loading || saving}
      onClick={() => { if (layout) void persist(layout); }}>{t('vr:saveLayout')}</button>
    {saved && <button className="secondary" disabled={loading || saving} onClick={() => void persist(null)}>{t('vr:forgetLayout')}</button>}
    <p>{t('vr:backgroundControls')}</p>
    <button className="secondary" disabled={!layout || loading || saving} onClick={() => layout && enter({
      ...layout, widthMetres, distanceMetres, arcDegrees, surroundings,
      subtitleDistanceMetres: hasSubtitles && subtitles ? subtitleDistance : null,
    })}>{t('vr:enterView')}</button>
  </details>;
}
