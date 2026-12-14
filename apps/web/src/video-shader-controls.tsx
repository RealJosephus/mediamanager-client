import type { ViewportShaderSettings } from '@mediamanager/host-core/web-engine';
import type { WebEngineTabViewport } from '@mediamanager/plugin-sdk';
import type { ActiveWorkspace } from './native-workspace';
import { Sheet } from './workspace-chrome';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ShaderPlan, ShaderProvider, ShaderTier } from '@mediamanager/host-core/video-shaders';
import { i18n } from '@mediamanager/i18n';
import { schemaInputError } from '@mediamanager/plugin-sdk';
import { defaultValuesForSchema, PluginFields, type PluginFieldValues } from './plugin-fields';
import type { LibraryHost } from './library-host-port';
import { openPluginWorker } from './library-source';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { usePlaybackPluginRevision } from './playback-plugin-events';
import type { ShaderTarget } from './video-shader-target';
import { HeadsetOptions } from './headset-options';

export function VideoShaderControls({ target, scope = 'local', host, expanded = false }: {
  target?: ShaderTarget; scope?: string; host?: LibraryHost; expanded?: boolean;
}) {
  const [opened, setOpened] = useState<ShaderTarget>();
  const plugins = usePlaybackPluginRevision('video-shader');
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
    {opened === target && <ShaderSettings host={host} key={scope + ':' + plugins} target={target} scope={scope} />}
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

type FrameSession = NonNullable<Awaited<ReturnType<ActiveWorkspace['attachShader']>>>;

// A preset belongs to the profile. A rendering job only lives as long as one media element.
export function WorkspaceVideoShaderControls({ owner, tab, open, close, suspended }: {
  owner: ActiveWorkspace; tab: WebEngineTabViewport; open: boolean; close(): void; suspended: boolean;
}) {
  const { profileId, tabId, video } = tab;
  const plugins = usePlaybackPluginRevision('video-shader');
  const store = useMemo(() => owner.shaderPreferences!(profileId), [owner, profileId]);
  const [settings, update] = useState<ViewportShaderSettings>();
  const [saving, save] = useState(false), [storageError, storageFailure] = useState(false);
  const [revision, retry] = useState(0);
  const [draft, setDraft] = useState<PluginFieldValues>({});
  const [frame, attach] = useState<FrameSession>();
  const [headsetError, setHeadsetError] = useState(false);
  const spatial = !suspended && !tab.crashed && !tab.loading && owner.enterHeadset && video?.mediaKey &&
    video.status !== 'protected' && video.spatial;
  const [catalog, load] = useState<{ providers: ShaderProvider[]; tier: ShaderTier }>();
  const [plans, list] = useState<ShaderPlan[]>([]);
  const [error, fail] = useState(false);
  const job = useRef<AbortController>(undefined);
  const enabled = !!settings?.allowSdr, provider = settings?.provider ?? '';
  const usable = !suspended && !tab.crashed && !tab.loading && video?.status === 'available';
  const needTarget = usable && enabled && (open || !!settings?.preset);
  const schema = catalog?.providers.find(item => item.id === provider)?.uiSchema;

  useEffect(() => {
    let current = true;
    storageFailure(false);
    void store.read().then(value => {
      if (current) { update(value); setDraft(value.values); }
    }).catch(() => { if (current) storageFailure(true); });
    return () => { current = false; };
  }, [store, revision]);

  async function commit(value: ViewportShaderSettings) {
    job.current?.abort();
    if (!value.allowSdr) { frame?.release(); update(value); }
    save(true);
    fail(false);
    try {
      await store.write(value);
      update(value);
      setDraft(value.values);
      storageFailure(false);
    } catch { storageFailure(true); }
    finally { save(false); }
  }

  useEffect(() => {
    let current = true, lease: FrameSession | undefined;
    job.current?.abort();
    attach(undefined); load(undefined); list([]); fail(false);
    if (!needTarget) return;
    void owner.attachShader(profileId, tabId).then(async next => {
      if (!current) { next?.release(); return; }
      if (!next) throw Error('Video changed');
      lease = next;
      const [tier, providers] = await Promise.all([next.target.tier(), owner.shaderCatalog().call('shaderProviders', 'webgpu')]);
      if (current && !next.target.lifetime?.aborted) {
        attach(next);
        load({ tier, providers });
      }
    }).catch(() => { if (current) { lease?.release(); fail(true); } });
    return () => { current = false; lease?.release(); };
  }, [owner, profileId, tabId, needTarget, video?.mediaKey, revision, plugins]);

  useEffect(() => {
    let current = true;
    list([]);
    if (!catalog || !provider || !settings?.values) return;
    if (!catalog.providers.some(item => item.id === provider) || schemaInputError(schema, settings.values)) {
      fail(true); return;
    }
    void owner.shaderCatalog().call('workspaceShaderPasses', provider, catalog.tier, settings.values, profileId).then(next => {
      if (current) { list(next); fail(!next.length); }
    }).catch(() => { if (current) fail(true); });
    return () => { current = false; };
  }, [owner, catalog, provider, schema, profileId, settings?.values]);

  const selected = plans.find(plan => plan.id === settings?.preset && plan.pluginId === provider);
  useEffect(() => {
    if (!enabled || !frame || !selected || frame.target.lifetime?.aborted || !needTarget || saving || storageError) return;
    const controller = job.current = new AbortController();
    const failed = () => {
      if (controller.signal.aborted || frame.target.lifetime?.aborted) return;
      controller.abort();
      fail(true);
    };
    void frame.target.apply(selected, true, controller.signal, failed).catch(failed);
    return () => controller.abort();
  }, [frame, enabled, selected, needTarget, saving, storageError]);

  if (!open) return null;
  const off = { value: '', label: 'Off' };
  const failed = error || !!catalog && !catalog.providers.length || !!plans.length && !!settings?.preset && !selected;
  return <Sheet title={spatial ? 'Video shaders and headset' : 'Video shaders'} close={close} suspended={suspended}>
    <div className="space-shaders">
      {!usable && <p role="status">{video?.status === 'protected' ? 'This video is protected. Showing the original picture.' :
        'Video enhancement is unavailable.'}</p>}
      <SettingSwitch label="Allow SDR output" checked={enabled} disabled={saving || !settings || !usable && !spatial && !enabled}
        description={spatial ? 'Shaders and headset view convert HDR to SDR. Applies only to this profile.' :
          'Shaders convert HDR to SDR. Applies only to this profile.'}
        onChange={allowSdr => void commit({ allowSdr, provider: '', preset: '', values: {} })} />
      {storageError && <p role="alert">Could not read or save this profile’s settings.</p>}
      {usable && enabled && catalog && settings && <>
        <ChoiceMenu label="Shader pack" disabled={saving} value={provider}
          choices={[off, ...catalog.providers.map(item => ({ value: item.id, label: item.name }))]}
          onChange={id => void commit({ ...settings, provider: id, preset: '',
            values: defaultValuesForSchema(catalog.providers.find(item => item.id === id)?.uiSchema) })} />
        {schema && <form onSubmit={event => {
          event.preventDefault();
          void commit({ ...settings, preset: '', values: draft });
        }}>
          <PluginFields key={provider} schema={schema} scope={JSON.stringify([provider, profileId])}
            locale={i18n.resolvedLanguage ?? 'en-US'} values={draft} busy={saving}
            change={(id, value) => setDraft(prev => ({ ...prev, [id]: value }))} />
          {settings.values !== draft && <button type="submit" className="secondary"
            disabled={saving || !!schemaInputError(schema, draft)}>Apply shader settings</button>}
        </form>}
        {provider && !!plans.length && <ChoiceMenu label="Video shader" disabled={saving} value={selected?.id ?? ''}
          choices={[off, ...plans.map(item => ({ value: item.id, label: item.name }))]}
          onChange={preset => void commit({ ...settings, preset })} />}
      </>}
      {failed && <p role="status">Video enhancement is unavailable. Showing the original picture.</p>}
      {(storageError || failed) && <button disabled={saving} onClick={() => retry(count => count + 1)}>Retry</button>}
      {spatial && enabled && !storageError && (settings?.preset && usable ?
        <p>Turn off the video shader to use headset view.</p> :
        <HeadsetOptions key={video.mediaKey} viewport host={owner.host} scope={profileId} title="Web video" loading={saving}
          displayAspect={spatial.width / spatial.height} hasSubtitles spatialDepthAvailable={owner.webDepth}
          enter={async layout => {
            setHeadsetError(false);
            try {
              await owner.enterHeadset!(profileId, tabId, video.mediaKey!, layout);
              return true;
            } catch { setHeadsetError(true); return false; }
          }} />)}
      {headsetError && <p role="alert">Headset view was interrupted. Check the original video and try again.</p>}
    </div>
  </Sheet>;
}
