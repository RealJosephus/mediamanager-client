import { pluginLabel } from '@mediamanager/i18n';
import { message as localText } from '@mediamanager/i18n';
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
import { ChoiceMenu, PlaybackOptions, SettingSwitch } from './selection-controls';
import { usePlaybackPluginRevision } from './playback-plugin-events';
import { videoAdapter, type ShaderTarget } from './video-shader-target';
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
  return <PlaybackOptions ref={details} label={localText('library:shaderPlugin')} onOpen={() => setOpened(target)}>
    {opened === target && <ShaderSettings host={host} key={scope + ':' + plugins} target={target} scope={scope} />}
  </PlaybackOptions>;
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
    if (host?.lifetime?.aborted) return;
    let active = true;
    const worker = openPluginWorker(host);
    host?.lifetime?.addEventListener('abort', worker.close, { once: true });
    void Promise.all([worker.call('shaderProviders', target.backend), target.tier()]).then(([providers, tier]) => {
      if (active) setCatalog({ worker, providers, tier });
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; host?.lifetime?.removeEventListener('abort', worker.close); worker.close(); };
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

  const off = { value: '', label: localText('common:off') };
  return <>
    {catalog && <ChoiceMenu label={localText('player:shaderPack')} value={provider} choices={[off, ...catalog.providers.map(p => ({ value: p.id, label: pluginLabel(p) }))]}
      onChange={id => {
        const defaults = defaultValuesForSchema(catalog.providers.find(item => item.id === id)?.uiSchema);
        setSelected(undefined); setPlans([]); setError(false); setValues(defaults); apply(defaults); setProvider(id);
      }} />}
    {schema && <form onSubmit={event => {
      event.preventDefault(); setSelected(undefined); setPlans([]); apply(values);
    }}>
      <PluginFields key={provider} schema={schema} scope={JSON.stringify([provider, scope])} locale={i18n.resolvedLanguage ?? 'en-US'} values={values}
        busy={false} change={(id, value) => setValues(prev => ({ ...prev, [id]: value }))} />
      {values !== applied && <button type="submit" className="secondary" disabled={!!schemaInputError(schema, values)}>{localText('player:applyShader')}</button>}
    </form>}
    {provider && plans.length > 0 && <>
      {target.backend === 'webgpu' && <SettingSwitch label={localText('player:allowSdr')} checked={allowSdr}
        description={localText('player:shaderToneMap')} onChange={setAllowSdr} />}
      <ChoiceMenu label={localText('player:shader')} value={selected?.id ?? ''}
        choices={[off, ...plans.map(p => ({ value: p.id, label: pluginLabel(p) }))]}
        onChange={id => { setError(false); setSelected(plans.find(p => p.id === id)); }} />
    </>}
    {(error || catalog?.providers.length === 0) && <p role="status">{localText('player:shaderUnavailable')}</p>}
  </>;
}

type FrameSession = NonNullable<Awaited<ReturnType<ActiveWorkspace['attachShader']>>>;

// A preset belongs to the profile. A rendering job only lives as long as one media element.
export function WorkspaceVideoShaderControls({ owner, tab, open, close, suspended, embedded }: {
  embedded?: boolean;
  owner: ActiveWorkspace; tab: WebEngineTabViewport; open: boolean; close(): void; suspended: boolean;
}) {
  const { profileId, tabId, video } = tab;
  const profile = useMemo(() => owner.playbackProfile(profileId), [owner, profileId]);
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
  const [catalog, load] = useState<{ providers: (ShaderProvider & { enabled: boolean })[]; tier: ShaderTier }>();
  const [plans, list] = useState<ShaderPlan[]>([]);
  const [error, fail] = useState(false);
  const job = useRef<AbortController>(undefined);
  const allowSdr = !!settings?.allowSdr;
  const provider = catalog?.providers.find(item => item.id === settings?.provider && item.enabled)?.id ?? '';
  const usable = !suspended && !tab.crashed && !tab.loading && video?.status === 'available';
  const needTarget = usable && !!settings?.preset && !embedded;
  const configure = !suspended && (!!embedded || open && usable && !needTarget);
  const schema = catalog?.providers.find(item => item.id === provider)?.uiSchema;

  useEffect(() => {
    let current = true;
    storageFailure(false);
    void store.read().then(value => {
      if (current) { update(value); setDraft(value.values); }
    }).catch(() => { if (current) storageFailure(true); });
    return () => { current = false; };
  }, [store, revision]);

  async function commit(value: ViewportShaderSettings, select?: string) {
    job.current?.abort();
    if (!value.preset) frame?.release();
    save(true);
    fail(false);
    try {
      if (select) {
        const providers = await profile?.shaderCatalog().call('workspaceShaderProviders', select);
        if (!providers?.some(item => item.id === select && item.enabled)) throw Error('forbidden');
        load(current => current && { ...current, providers });
      }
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
    if (!profile || profile.host.lifetime?.aborted) return;
    if (!needTarget && !configure) return;
    // Neither the Settings tab nor a revoked preset may attach to a video.
    // Check eligibility before opening a frame session, and again in the
    // worker when requesting executable passes.
    void profile.shaderCatalog().call('workspaceShaderProviders').then(async providers => {
      if (!current) return;
      if (configure || !providers.some(item => item.id === settings?.provider && item.enabled)) {
        const tier = await videoAdapter().then(value => value.tier).catch(() => 'fast' as const);
        if (current) load({ tier, providers });
        return;
      }
      const next = await owner.attachShader(profileId, tabId);
      if (!current) { next?.release(); return; }
      if (!next) throw Error(localText('player:videoChanged'));
      lease = next;
      const tier = await next.target.tier();
      if (current && !next.target.lifetime?.aborted) {
        attach(next);
        load({ tier, providers });
      }
    }).catch(() => { if (current) { lease?.release(); fail(true); } });
    return () => { current = false; lease?.release(); };
  }, [owner, profile, profileId, tabId, needTarget, configure, settings?.provider, video?.mediaKey, revision, plugins]);

  useEffect(() => {
    let current = true;
    list([]);
    if (!profile || profile.host.lifetime?.aborted || !catalog || !provider || !settings?.values) return;
    if (!catalog.providers.some(item => item.id === provider) || schemaInputError(schema, settings.values)) {
      fail(true); return;
    }
    void profile.shaderCatalog().call('workspaceShaderPasses', provider, catalog.tier, settings.values, profileId).then(next => {
      if (current) { list(next); fail(!next.length); }
    }).catch(() => { if (current) { frame?.release(); fail(true); } });
    return () => { current = false; };
  }, [profile, catalog, provider, schema, profileId, settings?.values, frame]);

  const selected = plans.find(plan => plan.id === settings?.preset && plan.pluginId === provider);
  useEffect(() => {
    if (!frame || !selected || frame.target.lifetime?.aborted || !needTarget || saving || storageError) return;
    const controller = job.current = new AbortController();
    const failed = () => {
      if (controller.signal.aborted || frame.target.lifetime?.aborted) return;
      controller.abort();
      fail(true);
    };
    void frame.target.apply(selected, allowSdr, controller.signal, failed).catch(failed);
    return () => controller.abort();
  }, [frame, allowSdr, selected, needTarget, saving, storageError]);

  if (!open) return null;
  const off = { value: '', label: localText('common:off') };
  const failed = error || !!catalog && !catalog.providers.length || !!plans.length && !!settings?.preset && !selected;
  const controls = <>
      {!embedded && !usable && !spatial && <p role="status">{video?.status === 'protected' ? localText('player:protectedVideo') :
        localText('player:enhancementUnavailable')}</p>}
      <SettingSwitch label={localText('player:allowSdr')} checked={allowSdr} disabled={saving || !settings || !embedded && !usable && !spatial && !allowSdr}
        description={embedded ? localText('workspace:pictureScope') : spatial ? localText('player:shaderHeadsetSdr') :
          localText('player:shaderProfileSdr')}
        onChange={value => { if (settings) void commit({ ...settings, allowSdr: value }); }} />
      {storageError && <p role="alert">{localText('player:profileError')}</p>}
      {(usable || embedded) && catalog && settings && <>
        <ChoiceMenu label={localText('player:shaderPack')} disabled={saving} value={provider}
          choices={[off, ...catalog.providers.map(item => ({ value: item.id, label: pluginLabel(item) }))]}
          onChange={id => void commit({ ...settings, provider: id, preset: '',
            values: defaultValuesForSchema(catalog.providers.find(item => item.id === id)?.uiSchema) }, id)} />
        {schema && <form onSubmit={event => {
          event.preventDefault();
          void commit({ ...settings, preset: '', values: draft });
        }}>
          <PluginFields key={provider} schema={schema} scope={JSON.stringify([provider, profileId])}
            locale={i18n.resolvedLanguage ?? 'en-US'} values={draft} busy={saving}
            change={(id, value) => setDraft(prev => ({ ...prev, [id]: value }))} />
          {settings.values !== draft && <button type="submit" className="secondary"
            disabled={saving || !!schemaInputError(schema, draft)}>{localText('player:applyShader')}</button>}
        </form>}
        {provider && !!plans.length && <ChoiceMenu label={localText('player:shader')} disabled={saving} value={selected?.id ?? ''}
          choices={[off, ...plans.map(item => ({ value: item.id, label: pluginLabel(item) }))]}
          onChange={preset => void commit({ ...settings, preset })} />}
      </>}
      {failed && <p role="status">{localText(embedded ? 'player:shaderFailure' : 'player:enhancementOff')}</p>}
      {(storageError || failed) && <button disabled={saving} onClick={() => retry(count => count + 1)}>{localText('common:retry')}</button>}
      {profile && spatial && allowSdr && !storageError && (settings?.preset && usable ?
        <p>{localText('player:shaderHeadsetHint')}</p> :
        <HeadsetOptions key={video.mediaKey} viewport host={profile.host} scope={profileId} title={localText('player:webVideo')} loading={saving}
          displayAspect={spatial.width / spatial.height} hasSubtitles spatialDepthAvailable={owner.webDepth}
          enter={async layout => {
            setHeadsetError(false);
            try {
              await owner.enterHeadset!(profileId, tabId, video.mediaKey!, layout);
              return true;
            } catch { setHeadsetError(true); return false; }
          }} />)}
      {headsetError && <p role="alert">{localText('player:headsetInterrupted')}</p>}
  </>;
  if (embedded) return controls;
  return <Sheet title={spatial ? localText('player:shadersHeadset') : localText('workspace:pictureEnhancement')} close={close} suspended={suspended}>
    <div className="space-shaders">{controls}</div>
  </Sheet>;
}
