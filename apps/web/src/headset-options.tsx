import { formatMeasurement, pluginLabel } from '@mediamanager/i18n';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { headsetControlLabels, i18n } from '@mediamanager/i18n';
import { pluginInputValues, type SourceSpatialVideo } from '@mediamanager/plugin-sdk';
import { defaultValuesForSchema, PluginFields, type PluginFieldValues } from './plugin-fields';
import { useEffect, useId, useRef, useState } from 'react';
import type { LibraryHost } from './library-host-port';
import { usePlaybackPluginRevision } from './playback-plugin-events';
import { queryDepth, type DepthChoice } from './spatial-depth';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { circularLensDegrees, circularLensModel, detectHeadsetLayout, lensFields, packings as packingOptions, screens as screenOptions,
  type LensModel, type Packing, type SavedHeadsetLayout, type Screen } from './headset-layout';

export function HeadsetOptions({ host, scope, title, sourcePacking, stereoMode, projectionMode, displayAspect, hasSubtitles, spatialDepthAvailable, saved, loading, save, enter, viewport }: {
  host?: LibraryHost; scope?: string;
  title: string; sourcePacking?: SourceSpatialVideo['packing']; stereoMode?: string; projectionMode?: string; displayAspect?: number; hasSubtitles?: boolean; spatialDepthAvailable?: boolean;
  saved?: SavedHeadsetLayout; loading?: boolean; viewport?: boolean;
  save?(layout: SavedHeadsetLayout | null): Promise<boolean>; enter(options: Record<string, unknown>): Promise<boolean>;
}) {
  const t = useMessages();
  const { formatLocale } = useDeviceFormats();
  const measure = (value: number) => formatMeasurement(value, formatLocale, 1);
  const screens = screenOptions.filter(item => !viewport || item.value === 'flat' || item.value === 'cylinder')
    .map(item => ({ ...item, label: t(item.label) }));
  const packings = packingOptions.map(item => ({ ...item, label: t(item.label) }));
  const [screenChoice, setScreenChoice] = useState<Screen | 'auto'>(viewport ? 'flat' : 'auto');
  const [packingChoice, setPackingChoice] = useState<Packing | 'auto'>('auto');
  const [eyeChoice, setEyeChoice] = useState<boolean>();
  const detected = detectHeadsetLayout(title, stereoMode, projectionMode, saved, displayAspect, sourcePacking);
  const views = stereoMode === 'mv-hevc-left-right' || stereoMode === 'mv-hevc-right-left' ? 'MV-HEVC'
    : stereoMode === 'mvc-left-right' || stereoMode === 'mvc-right-left' ? 'H.264 MVC' : undefined;
  const packingChoices = views ? [{ value: 'mono', label: t('vr:primaryEye') }, { value: 'full-sbs', label: t('vr:bothEyes') }] as const : packings;
  const projection = screenChoice === 'auto' ? detected.projection : screenChoice;
  const packing = viewport ? 'mono' : packingChoice === 'auto' ? detected.packing : packingChoice;
  const swapEyes = packing !== 'mono' && (eyeChoice ?? detected.swapEyes);
  const [selectedId, selectDepth] = useState<string>(), [strength, setStrength] = useState(50);
  const [entering, setEntering] = useState(false);
  const [depthError, setDepthError] = useState(false);
  const [plugins, setPlugins] = useState<DepthChoice[]>([]);
  const [depthFields, setDepthFields] = useState<PluginFieldValues>({});
  const session = useRef<AbortController | null>(null);
  const depthRevision = usePlaybackPluginRevision('spatial-depth');
  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    setPlugins([]); selectDepth(undefined);
    if (spatialDepthAvailable) void queryDepth({ displayAspect }, controller.signal, { host }).then(setPlugins).catch(() => {
      if (!controller.signal.aborted) setDepthError(true);
    });
    return () => controller.abort();
  }, [spatialDepthAvailable, displayAspect, host, depthRevision]);
  const canConvert = spatialDepthAvailable && !views && (viewport || detected.packing === 'mono') && packing === 'mono' &&
    (projection === 'flat' || projection === 'cylinder');
  const depth = canConvert && plugins.find(p => p.id === selectedId);
  const [widthMetres, setWidthMetres] = useState(2.4), [distanceMetres, setDistanceMetres] = useState(2);
  const [arcDegrees, setArcDegrees] = useState(70);
  const [selectedLens, selectLens] = useState<LensModel>();
  const [lensChoice, setLensDegrees] = useState<number>();
  const lensModel = selectedLens ?? saved?.lensModel ?? circularLensModel(title) ?? 'equidistant';
  const lensDegrees = Math.min(lensFields[lensModel], lensChoice ?? saved?.lensDegrees ?? circularLensDegrees(title) ?? 180);
  const [convergenceChoice, setConvergenceDegrees] = useState<number>();
  const convergenceDegrees = convergenceChoice ?? saved?.convergenceDegrees ?? 0;
  const [saving, setSaving] = useState(false), [saveError, setSaveError] = useState(false);
  const review = useId();
  const lenses = [
    { value: 'equidistant', label: t('vr:equidistant') }, { value: 'mkx200', label: 'iZugar MKX200' },
    { value: 'mkx22', label: 'iZugar MKX22 / MKX220' }, { value: 'vrca220', label: 'DZO VRCA220' },
    { value: 'rf52', label: 'Canon RF 5.2 mm' },
  ] as const;
  const layout: SavedHeadsetLayout | null = projection && packing ? {
    projection, packing, swapEyes, lensDegrees: projection === 'fisheye' ? lensDegrees : undefined,
    lensModel: projection === 'fisheye' ? lensModel : undefined,
    convergenceDegrees: packing === 'mono' ? 0 : convergenceDegrees,
  } : null;
  async function persist(value: SavedHeadsetLayout | null) {
    if (!save || entering || saving) return;
    setSaving(true); setSaveError(false);
    try {
      if (!await save(value)) { setSaveError(true); return; }
      if (!value) {
        setScreenChoice('auto'); setPackingChoice('auto'); setEyeChoice(undefined);
        selectLens(undefined); setLensDegrees(undefined); setConvergenceDegrees(undefined);
      }
    } catch { setSaveError(true); }
    finally { setSaving(false); }
  }
  const [subtitles, setSubtitles] = useState(true);
  const [subtitleDistance, setSubtitleDistance] = useState(2);
  const [surroundings, setSurroundings] = useState(false);
  return <div className="headset-options">
    <ChoiceMenu<Screen | 'auto'> label={t('vr:screen')} value={screenChoice} onChange={setScreenChoice} choices={viewport ? screens : [
      { value: 'auto', label: t('vr:automaticLayout', { layout: screens.find(item => item.value === detected.projection)?.label ?? (t('vr:unsupportedProjection', { projection: projectionMode ?? '' })) }) }, ...screens]} />
    {!viewport && <ChoiceMenu<Packing | 'auto'> label={t('vr:stereoLayout')} value={packingChoice} onChange={setPackingChoice} choices={[
      { value: 'auto', label: t('vr:automaticLayout', { layout: views ?? packings.find(item => item.value === detected.packing)?.label ?? t('vr:unsupportedLayout') }) },
      ...packingChoices]} />}
    {canConvert && <>
      {plugins.map(plugin => <SettingSwitch key={plugin.id} label={t('vr:spatialDepth', { name: pluginLabel(plugin) })}
        checked={plugin.id === selectedId} disabled={entering} onChange={on => {
          setDepthFields(defaultValuesForSchema(plugin.uiSchema)); selectDepth(on ? plugin.id : undefined);
        }} />)}
      {depth && <>
        {depth.uiSchema && <PluginFields key={depth.id} scope={depth.id} schema={depth.uiSchema} locale={i18n.resolvedLanguage ?? 'en-US'}
          values={depthFields} change={(id, value) => setDepthFields(prev => ({ ...prev, [id]: value }))} busy={entering} />}
        <p>{t('vr:depthModelInstall')}</p>
        <p>{t('vr:depthControl')}</p>
        <label>{t('vr:depthStrength')} <input type="range" min="1" max="100" step="1" value={strength}
          onChange={e => setStrength(e.target.valueAsNumber)} /><output>{strength}%</output></label>
      </>}
    </>}
    {((packing && packing !== 'mono') || depth) && <>
      <SettingSwitch label={t('vr:swapEyes')} checked={depth ? !!eyeChoice : swapEyes} onChange={setEyeChoice} />
      <label>{t('vr:stereoConvergence')} <input type="range" min="-2" max="2" step="0.1" value={convergenceDegrees}
        aria-valuetext={t('vr:degrees', { value: measure(convergenceDegrees) })} onChange={e => setConvergenceDegrees(e.target.valueAsNumber)} />
        <output>{t('vr:shortDegrees', { value: measure(convergenceDegrees) })}</output></label>
    </>}
    {(projection === 'flat' || projection === 'cylinder') && <>
      <label>{t('vr:screenWidth')} <input type="range" min="0.6" max="6" step="0.1" value={widthMetres}
        aria-valuetext={t('vr:metres', { value: measure(widthMetres) })} onChange={e => setWidthMetres(e.target.valueAsNumber)} />
        <output>{t('vr:shortMetres', { value: measure(widthMetres) })}</output></label>
      <label>{t('vr:viewingDistance')} <input type="range" min="0.5" max="6" step="0.1" value={distanceMetres}
        aria-valuetext={t('vr:metres', { value: measure(distanceMetres) })} onChange={e => setDistanceMetres(e.target.valueAsNumber)} />
        <output>{t('vr:shortMetres', { value: measure(distanceMetres) })}</output></label>
    </>}
    {projection === 'cylinder' && <label>{t('vr:screenArc')} <input type="range" min="20" max="160" step="1" value={arcDegrees}
      aria-valuetext={t('vr:degrees', { value: arcDegrees })} onChange={e => setArcDegrees(e.target.valueAsNumber)} />
      <output>{t('vr:shortDegrees', { value: arcDegrees })}</output></label>}
    {projection === 'fisheye' && <>
      <ChoiceMenu<LensModel> label={t('vr:lensModel')} value={lensModel} onChange={value => {
        selectLens(value); setLensDegrees(value === 'equidistant' ? lensDegrees : lensFields[value]);
      }} choices={lenses} />
      <label>{t('vr:lensField')} <input type="range" min="180" max={lensFields[lensModel]} step="1" value={lensDegrees}
        aria-valuetext={t('vr:degrees', { value: lensDegrees })} onChange={e => setLensDegrees(e.target.valueAsNumber)} />
        <output>{t('vr:shortDegrees', { value: lensDegrees })}</output></label>
    </>}
    {hasSubtitles && <>
      <SettingSwitch label={t('vr:showSubtitles')} checked={subtitles} onChange={setSubtitles} />
      <p>{t('vr:spatialSubtitlesHint')}</p>
      {subtitles && <label>{t('vr:subtitleDistance')} <input type="range" min="0.5" max="6" step="0.1" value={subtitleDistance}
        aria-valuetext={t('vr:metres', { value: measure(subtitleDistance) })} onChange={e => setSubtitleDistance(e.target.valueAsNumber)} />
        <output>{t('vr:shortMetres', { value: measure(subtitleDistance) })}</output></label>}
    </>}
    <SettingSwitch label={t('vr:showSurroundings')} checked={surroundings} onChange={setSurroundings} />
    {save && layout && <section className="headset-review" id={review}>
      <h3>{t('vr:layoutContents')}</h3>
      <dl>
        <dt>{t('vr:screen')}</dt><dd>{screens.find(entry => entry.value === layout.projection)?.label}</dd>
        <dt>{t('vr:stereoLayout')}</dt><dd>{packingChoices.find(entry => entry.value === layout.packing)?.label}</dd>
        <dt>{t('vr:eyeOrder')}</dt><dd>{t(layout.swapEyes ? 'vr:reversedEyes' : 'vr:standardEyes')}</dd>
        <dt>{t('vr:stereoConvergence')}</dt><dd>{t('vr:shortDegrees', { value: measure(layout.convergenceDegrees) })}</dd>
        {layout.lensDegrees !== undefined && <>
          <dt>{t('vr:lensModel')}</dt><dd>{lenses.find(lens => lens.value === layout.lensModel)?.label}</dd>
          <dt>{t('vr:lensField')}</dt><dd>{t('vr:shortDegrees', { value: layout.lensDegrees })}</dd>
        </>}
      </dl>
      <p>{t('vr:sessionSettings')}</p>
    </section>}
    {saveError && <p role="alert">{t('vr:saveFailed')}</p>}
    {save && <button className="secondary" disabled={!layout || loading || saving || entering} aria-describedby={layout ? review : undefined}
      onClick={() => { if (layout) void persist(layout); }}>{t('vr:saveLayout')}</button>}
    {save && saved && <button className="secondary" disabled={loading || saving || entering} onClick={() => void persist(null)}>{t('vr:forgetLayout')}</button>}
    <p>{t('vr:backgroundControls')}</p>
    <button className="secondary" disabled={!layout || loading || saving || entering} onClick={async () => {
      if (!layout) return;
      setEntering(true); setDepthError(false);
      try {
        let depthOptions;
        if (depth) {
          const signal = session.current!.signal;
          const descriptor = await queryDepth({ displayAspect, pluginId: depth.id, values: pluginInputValues(depth.uiSchema, depthFields) },
            signal, { host, slotId: scope });
          signal.throwIfAborted();
          depthOptions = { ...descriptor, pluginId: depth.id, strength: strength / 100 };
        }
        await enter({ ...layout, widthMetres, distanceMetres, arcDegrees, surroundings,
          controlLabels: headsetControlLabels(),
          ...(depthOptions && { depth: depthOptions, swapEyes: !!eyeChoice, convergenceDegrees }),
          subtitleDistanceMetres: hasSubtitles && subtitles ? subtitleDistance : null });
      } catch { setDepthError(true); }
      finally { setEntering(false); }
    }}>{t(entering && depth ? 'vr:preparingDepth' : 'vr:enterView')}</button>
    {depthError && <p role="alert">{t('vr:depthPluginError')}</p>}
  </div>;
}
