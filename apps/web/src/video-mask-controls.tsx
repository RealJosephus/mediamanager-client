import { i18n } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { RegisteredPluginStatus } from '@mediamanager/host-core';
import { pluginInputValues, schemaInputError, type DanmakuComment } from '@mediamanager/plugin-sdk';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { DanmakuOverlay } from './danmaku-overlay';
import type { openPluginWorker } from './library-source';
import { defaultValuesForSchema, PluginFields, type PluginFieldValues } from './plugin-fields';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import type { MaskFrameSource, MaskPlan } from './video-mask-plan';

export function DanmakuLayer({ stage, comments, readTime, offset, onError, source, worker, scope }: {
  stage: HTMLElement; comments: readonly DanmakuComment[]; readTime(): number; offset: number; onError(): void;
  source?: MaskFrameSource; worker: ReturnType<typeof openPluginWorker>; scope: string;
}) {
  const t = useMessages();
  const [gpu, setGpu] = useState(false), [plugins, setPlugins] = useState<RegisteredPluginStatus[]>([]);
  const [id, setId] = useState(''), [requested, setRequested] = useState(false);
  const [fields, setFields] = useState<PluginFieldValues>({}), [applied, setApplied] = useState<PluginFieldValues>();
  const [plan, setPlan] = useState<MaskPlan | null>(null), [failed, setFailed] = useState(false);
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    const lifetime = source?.lifetime;
    setBlocked(!!lifetime?.aborted);
    const stop = () => setBlocked(true);
    lifetime?.addEventListener('abort', stop);
    return () => lifetime?.removeEventListener('abort', stop);
  }, [source]);
  const available = !!source && !blocked && !source.lifetime?.aborted && gpu;
  const selected = plugins.find(item => item.id === id);
  function choose(plugin: RegisteredPluginStatus) {
    const defaults = defaultValuesForSchema(plugin.manifest.uiSchema);
    setId(plugin.id); setFields(defaults); setApplied(schemaInputError(plugin.manifest.uiSchema, defaults) ? undefined : defaults);
    setPlan(null); setFailed(false);
  }
  useEffect(() => {
    let active = true;
    if (available) void worker.call('listVideoMasks', true).then(items => {
      if (active) { setPlugins(items); if (items[0]) choose(items[0]); }
    }).catch(() => { if (active) setFailed(true); });
    else { setPlugins([]); setRequested(false); }
    return () => { active = false; };
  }, [available, worker]);
  useEffect(() => {
    let active = true;
    if (available && requested && id && applied) {
      void worker.call('configureVideoMask', id, pluginInputValues(selected?.manifest.uiSchema, applied), scope).then(result => {
        if (active) setPlan(result);
      }).catch(() => { if (active) { setFailed(true); setRequested(false); } });
    }
    return () => {
      active = false;
      if (requested) void worker.call('configureVideoMask', null, {}, scope).catch(() => {});
    };
  }, [available, requested, id, applied, scope, worker, selected]);
  return <>
    {available && selected && <>
      <SettingSwitch label={t('danmaku:foregroundMask')} checked={requested} onChange={value => {
        setFailed(false); setPlan(null); setRequested(value);
      }} />
      {requested && <form onSubmit={event => { event.preventDefault(); if (!schemaInputError(selected.manifest.uiSchema, fields)) setApplied(fields); }}>
        {plugins.length > 1 && <ChoiceMenu label={t('danmaku:maskProvider')} value={id}
          choices={plugins.map(p => ({ value: p.id, label: p.name }))}
          onChange={value => { const next = plugins.find(p => p.id === value); if (next) choose(next); }} />}
        {selected.manifest.uiSchema && <PluginFields key={id} scope={id + '/' + scope} schema={selected.manifest.uiSchema} locale={i18n.resolvedLanguage ?? 'en-US'}
          values={fields} change={(key, value) => setFields(prev => ({ ...prev, [key]: value }))} busy={false} />}
        {fields !== applied && <button className="secondary" type="submit" disabled={!!schemaInputError(selected.manifest.uiSchema, fields)}>{t('danmaku:applyMask')}</button>}
      </form>}
    </>}
    {failed && <p role="status">{t('danmaku:maskUnavailable')}</p>}
    {createPortal(<DanmakuOverlay comments={comments} readTime={readTime} offset={offset} onError={onError}
      source={source} mask={available && requested ? plan : null} onMaskSupport={setGpu}
      onMaskError={() => { setFailed(true); setPlan(null); setRequested(false); }} />, stage)}
  </>;
}
