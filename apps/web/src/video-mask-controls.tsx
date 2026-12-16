import { pluginLabel } from '@mediamanager/i18n';
import { commentDefaults, type DanmakuSettings } from '@mediamanager/app-state/danmaku';
import { i18n } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { RegisteredPluginStatus } from '@mediamanager/host-core';
import { pluginInputValues, schemaInputError, type DanmakuComment } from '@mediamanager/plugin-sdk';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { NativeCommentOverlay } from './native-comment-overlay';
import { DanmakuOverlay } from './danmaku-overlay';
import type { CommentClock } from './danmaku-layout';
import type { openPluginWorker } from './library-source';
import { defaultValuesForSchema, PluginFields, type PluginFieldValues } from './plugin-fields';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import type { MaskFrameSource, MaskPlan } from './video-mask-plan';

export function DanmakuLayer({ stage, comments, readClock, settings, busy, onChange, onError, source, worker, scope }: {
  stage: HTMLElement; comments: readonly DanmakuComment[]; readClock(): CommentClock; onError(): void;
  settings: DanmakuSettings; busy: boolean; onChange(next: DanmakuSettings): void;
  source?: MaskFrameSource; worker: ReturnType<typeof openPluginWorker>; scope: string;
}) {
  const t = useMessages();
  const { offset, layout = commentDefaults } = settings;
  const [gpu, setGpu] = useState<boolean>(), [plugins, setPlugins] = useState<RegisteredPluginStatus[]>([]);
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
  const native = source?.kind === 'native' ? source : undefined;
  const available = !!source && !blocked && !source.lifetime?.aborted && (!!native || !!gpu);
  const selected = plugins.find(item => item.id === id);
  function choose(plugin: RegisteredPluginStatus) {
    const defaults = defaultValuesForSchema(plugin.manifest.uiSchema);
    setId(plugin.id); setFields(defaults); setApplied(schemaInputError(plugin.manifest.uiSchema, defaults) ? undefined : defaults);
    setPlan(null); setFailed(false);
  }
  useEffect(() => {
    let active = true;
    if (available) void worker.call('listVideoMasks', true).then(items => {
      const eligible = native ? items.filter(p => native.providers.includes(p.id)) : items;
      if (active) { setPlugins(eligible); if (eligible[0]) choose(eligible[0]); else setFailed(true); }
    }).catch(() => { if (active) setFailed(true); });
    else { setPlugins([]); setRequested(false); }
    return () => { active = false; };
  }, [available, worker, native]);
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
        <div className="danmaku-mask-options">
          <SettingSwitch label={t('danmaku:unmaskControls')} checked={settings.unmaskControls !== false} disabled={busy}
            onChange={unmaskControls => onChange({ ...settings, unmaskControls })} />
          <SettingSwitch label={t('danmaku:unmaskFixed')} checked={settings.unmaskFixed !== false} disabled={busy}
            onChange={unmaskFixed => onChange({ ...settings, unmaskFixed })} />
        </div>
        {plugins.length > 1 && <ChoiceMenu label={t('danmaku:maskProvider')} value={id}
          choices={plugins.map(p => ({ value: p.id, label: pluginLabel(p.manifest) }))}
          onChange={value => { const next = plugins.find(p => p.id === value); if (next) choose(next); }} />}
        {selected.manifest.uiSchema && <PluginFields ranges key={id} scope={id + '/' + scope} schema={selected.manifest.uiSchema} locale={i18n.resolvedLanguage ?? 'en-US'}
          values={fields} change={(key, value) => setFields(prev => ({ ...prev, [key]: value }))} busy={false} />}
        {fields !== applied && <button className="secondary" type="submit" disabled={!!schemaInputError(selected.manifest.uiSchema, fields)}>{t('danmaku:applyMask')}</button>}
      </form>}
    </>}
    {(failed || blocked || !source || (!native && gpu === false)) && <p role="status">{t('danmaku:maskUnavailable')}</p>}
    {createPortal(native && available && requested && plan
      ? <NativeCommentOverlay appearance={layout} target={native} plan={plan} comments={comments} readClock={readClock} offset={offset}
          failed={() => { setFailed(true); setPlan(null); setRequested(false); }} />
      : <DanmakuOverlay layout={layout} comments={comments} readClock={readClock} offset={offset} onError={onError}
      source={source?.kind === 'native' ? undefined : source} mask={available && requested ? plan : null} onMaskSupport={setGpu}
      onMaskError={() => { setFailed(true); setPlan(null); setRequested(false); }} />, stage)}
  </>;
}
