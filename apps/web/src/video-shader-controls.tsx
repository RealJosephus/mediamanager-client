import { useEffect, useRef, useState } from 'react';
import type { ShaderPlan, ShaderProvider, ShaderTier } from '@mediamanager/host-core/video-shaders';
import { i18n } from '@mediamanager/i18n';
import { schemaInputError } from '@mediamanager/plugin-sdk';
import { defaultValuesForSchema, PluginFields, type PluginFieldValues } from './plugin-fields';
import type { LibraryHost } from './library-host-port';
import { openPluginWorker } from './library-source';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import type { ShaderTarget } from './video-shader-target';

export function VideoShaderControls({ target, scope = 'local', host, expanded = false }: {
  target?: ShaderTarget; scope?: string; host?: LibraryHost; expanded?: boolean;
}) {
  const [opened, setOpened] = useState<ShaderTarget>();
  const details = useRef<HTMLDetailsElement>(null);
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    if (details.current) details.current.open = expanded;
    setOpened(expanded ? target : undefined);
    setBlocked(!!target?.lifetime?.aborted);
    const stop = () => setBlocked(true);
    target?.lifetime?.addEventListener('abort', stop);
    return () => target?.lifetime?.removeEventListener('abort', stop);
  }, [target, expanded]);
  if (!target || blocked || target.lifetime?.aborted) return null;
  return <details ref={details} className="audio-options" onToggle={e => { if (e.currentTarget.open) setOpened(target); }}>
    <summary>Video shaders</summary>
    {opened === target && <ShaderSettings host={host} key={scope} target={target} scope={scope} />}
  </details>;
}

function ShaderSettings({ target, scope, host }: { target: ShaderTarget; scope: string; host?: LibraryHost }) {
  const [catalog, setCatalog] = useState<{ worker: ReturnType<typeof openPluginWorker>; tier: ShaderTier;
    providers: ShaderProvider[] }>();
  const [provider, setProvider] = useState(''), [plans, setPlans] = useState<ShaderPlan[]>([]);
  const [selected, setSelected] = useState<ShaderPlan>(), [allowSdr, setAllowSdr] = useState(false);
  const [error, setError] = useState(false);
  const [values, setValues] = useState<PluginFieldValues>({}), [applied, apply] = useState<PluginFieldValues>({});
  const schema = catalog?.providers.find(item => item.id === provider)?.uiSchema;
  useEffect(() => {
    let active = true;
    const worker = openPluginWorker(host);
    void Promise.all([worker.call('shaderProviders', target.backend), target.tier()]).then(([providers, tier]) => {
      if (active) setCatalog({ worker, providers, tier });
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; worker.close(); };
  }, [host, target]);
  useEffect(() => {
    let active = true;
    if (provider && catalog && !schemaInputError(schema, applied)) void catalog.worker.call('shaderPasses', target.backend, provider, catalog.tier, applied, scope).then(next => {
      if (active) { setPlans(next); setError(!next.length); }
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [target, provider, catalog, applied, scope, schema]);
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    const failed = () => { if (!controller.signal.aborted) { setError(true); setSelected(undefined); } };
    void target.apply(selected, allowSdr, controller.signal, failed).catch(failed);
    return () => controller.abort();
  }, [selected, allowSdr, target]);

  const off = { value: '', label: 'Off' };
  return <>
    {catalog && <ChoiceMenu label="Shader pack" value={provider} choices={[off, ...catalog.providers.map(p => ({ value: p.id, label: p.name }))]}
      onChange={id => {
        const defaults = defaultValuesForSchema(catalog.providers.find(item => item.id === id)?.uiSchema);
        setSelected(undefined); setPlans([]); setError(false); setValues(defaults); apply(defaults); setProvider(id);
      }} />}
    {schema && <form onSubmit={event => {
      event.preventDefault(); setSelected(undefined); setPlans([]); apply(values);
    }}>
      <PluginFields key={provider} schema={schema} scope={JSON.stringify([provider, scope])} locale={i18n.resolvedLanguage ?? 'en-US'} values={values}
        busy={false} change={(id, value) => setValues(prev => ({ ...prev, [id]: value }))} />
      {values !== applied && <button type="submit" className="secondary" disabled={!!schemaInputError(schema, values)}>Apply shader settings</button>}
    </form>}
    {provider && plans.length > 0 && <>
      {target.backend === 'webgpu' && <>
        <p>Shaders display video in SDR. HDR video will be converted to SDR while a shader is active.</p>
        <SettingSwitch label="Allow SDR output" checked={allowSdr} onChange={value => {
          setSelected(undefined); setAllowSdr(value);
        }} />
      </>}
      <ChoiceMenu label="Video shader" value={selected?.id ?? ''} disabled={target.backend === 'webgpu' && !allowSdr}
        choices={[off, ...plans.map(p => ({ value: p.id, label: p.name }))]}
        onChange={id => { setError(false); setSelected(plans.find(p => p.id === id)); }} />
    </>}
    {(error || catalog?.providers.length === 0) && <p role="status">Video shaders are unavailable for this playback session.</p>}
  </>;
}
