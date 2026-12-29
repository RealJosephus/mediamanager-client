import { message, resolvedUiLocale } from '@mediamanager/i18n';
import { deviceFormats } from '@mediamanager/i18n/react';
import { bookFormat, bookPreferences } from '@mediamanager/app-state/reading';
import { invoke } from '@tauri-apps/api/core';
import { createPluginRuntimeRegistry } from '@mediamanager/host-core';
import { matchMediaLink } from '@mediamanager/plugin-sdk';
import { viewportMedia, type PagePresentation } from './viewport-media';
import { createWebEngine, type SelectedDownload, type WebPresentation } from '@mediamanager/host-core/web-engine';
import type { ScriptServices } from '@mediamanager/host-core/web-scripts';
import { scriptHttp } from './native-script-http';
import type { ScopedStorage, SourceFetch, WebDataRemoval, WorkspaceDownloadItem, WorkspacePlugin, WorkspaceSession } from '@mediamanager/plugin-sdk';
import type { ViewportPolicy } from '@mediamanager/host-core/web-viewport';
import { hostPluginStorage, type LibraryHost } from './library-host-port';
import { openPluginWorker } from './library-source';
import { nativeWebStage } from './native-stage';
import { browserPerformance } from './browser-performance';
import { discoverWorkspaces } from './plugin-loader';
import { providerChannel } from './provider-channel';
import { workspaceGrant, type PluginGrantState } from './workspace-grant';
import { workspaceEffectStorage, workspacePlaybackHost } from './workspace-playback';
import type { WorkspaceStart } from './workspace-worker';

declare const __MM_SITE_PLAYER__: string;
export type PageTool = 'print' | 'screenshot' | 'devtools';
export type { SelectedDownload };

function load(file: string): WorkspacePlugin['openWorkspace'] {
  return async (values, context) => {
    context.signal?.throwIfAborted();
    if (!/^assets\/provider-[a-f0-9]{64}\.js$/.test(file)) throw Error('Invalid workspace program');
    const worker = new Worker(new URL('./workspace-worker.ts', import.meta.url), { type: 'module' });
    const { port1, port2 } = new MessageChannel();
    const engine = context.webEngine;
    const methods = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    // Expose only own controller operations. The transport, geometry and stage
    // transitions remain private, including when a worker sends malformed calls.
    for (const [name, method] of Object.entries(engine ?? {})) {
      if (typeof method === 'function') methods.set(name, (...args) => method(...args));
    }
    let closed = false;
    let pending = Promise.resolve<unknown>(undefined);
    const channel = providerChannel(port1, (name, args) => {
      // The filter manager serializes its own writes. Fetching lists must not
      // queue navigation, closing a tab or player updates behind a slow server.
      if (!closed && name === 'engine' && args[0] === 'contentFilters' && engine?.contentFilters) {
        return engine.contentFilters(args[1] as Parameters<typeof engine.contentFilters>[0]);
      }
      if (name === 'getResource' && context.fetch && typeof args[0] === 'string' && !closed) {
        // A background subscription must not hold up the renderer's command queue.
        return context.fetch(args[0], { signal: context.signal }).then(async reply => ({ status: reply.status, text: await reply.text() }));
      }
      async function service() {
        if (closed) throw Error('Workspace closed');
        context.signal?.throwIfAborted();
        const [key, ...params] = args;
        if (name === 'listKeys') return context.storage.listKeys();
        if (typeof key !== 'string') throw Error('Invalid key');
        if (name === 'get') return context.storage.get(key);
        if (name === 'set' && typeof params[0] === 'string') return context.storage.set(key, params[0]);
        if (name === 'delete') return context.storage.delete(key);
        const method = name === 'engine' && methods.get(key);
        if (!method) throw Error('Operation unavailable');
        return method(...params);
      }
      pending = pending.then(service, service);
      return pending;
    }, close);
    function close() {
      if (closed) return;
      closed = true;
      context.signal?.removeEventListener('abort', close);
      channel.close();
      worker.terminate();
    }
    worker.onerror = worker.onmessageerror = close;
    context.signal?.addEventListener('abort', close, { once: true });
    const { deviceId, locale, appVersion, formatLocale, hourCycle } = context;
    try {
      worker.postMessage({ port: port2, program: new URL(file, document.baseURI).href, metadata: { deviceId, locale, appVersion, formatLocale, hourCycle }, values,
        canFetch: !!context.fetch,
        engine: engine && { backend: engine.backend, defaultContentMode: engine.defaultContentMode, namedProfiles: engine.namedProfiles, privateProfiles: engine.privateProfiles,
          privateWindow: engine.privateWindow, userAgents: engine.userAgents, dataRemoval: engine.dataRemoval, downloadTargets: engine.downloadTargets,
          methods: [...methods.keys()] },
      } satisfies WorkspaceStart, [port2]);
    } catch (reason) { close(); throw reason; }
    return {
      getSnapshot: () => channel.call('snapshot'),
      executeAction: (action, data) => channel.call('execute', action, data),
      async dispose() {
        if (closed) return;
        const timer = window.setTimeout(close, 1500);
        try { await channel.call('dispose'); }
        finally { clearTimeout(timer); close(); }
      },
    } satisfies WorkspaceSession;
  };
}

function scopedStorage(host: LibraryHost, pluginId: string, slotId: string): ScopedStorage {
  return hostPluginStorage(command => host.storage(command)).scopedPluginStorage(pluginId, slotId);
}

export async function nativeWorkspaces(host: LibraryHost) {
  const entries = discoverWorkspaces(load);
  const capabilities = await invoke<{ namedProfiles: boolean; privateProfiles?: boolean; privateWindow?: boolean; privateWindows?: boolean;
    privateWorkspace?: string | null;
    pageTools?: PageTool[]; downloadTargets?: 'same-origin' | 'http'; dataRemoval?: WebDataRemoval; documentScripts?: boolean; webExtensions?: boolean; webHeadset?: boolean; webDepth?: boolean;
    hardwareAcceleration?: boolean; inlineVideo?: boolean; menuClip?: boolean; downloadFolder?: boolean }>('web_engine', { request: { operation: 'capabilities' } })
    .catch(() => undefined);
  const options = { availableHostCapabilities: new Set<'webEngine'>(capabilities ? ['webEngine'] : []),
    fetchSource: (base: string, pluginId: string): SourceFetch => async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const origins = list().find(record => record.id === pluginId && record.enabled)?.manifest.networkOrigins;
      if (!origins?.includes(base) || !origins.includes(url.origin) || url.protocol !== 'https:' ||
        url.username || url.password || url.hash) throw Error('Undeclared workspace origin');
      const signal = init?.signal ?? (input instanceof Request ? input.signal : new AbortController().signal);
      const reply = await host.fetch({ pluginId, base, url: url.href, method: 'GET', headers: [], follow: false, timeoutMs: 30000 }, signal);
      if (reply.binary !== undefined || reply.redirected || !reply.body) throw Error('Expected a text resource');
      return new Response(reply.body, { status: reply.status });
    },
    webPreferences: scopedStorage(host, 'host-browser', 'web-preferences'),
    scopedStorage: (id: string, slot: string) => scopedStorage(host, id, slot) };
  const registry = createPluginRuntimeRegistry(entries.filter(entry => capabilities?.documentScripts ||
    !(entry.manifest as { webMatches?: unknown }).webMatches), options);
  const list = () => registry.listPlugins('workspace').filter(item => item.eligible);
  if (!list().length && !capabilities?.privateWindow) return;
  const saved = new Map(await host.storage({ operation: 'pluginEnabledStates' }) as [string, boolean][]);
  for (const item of list()) {
    const enabled = saved.get(item.id);
    if (enabled !== undefined) await registry.setPluginEnabled(item.id, enabled);
  }
  const browser = () => registry.browserWorkspace(capabilities?.privateWindow ? capabilities.privateWorkspace ?? undefined : undefined);
  return {
    list, browser,
    privateWindow: capabilities?.privateWindow === true,
    closePrivateWindow: () => invoke<void>('web_engine', { request: { operation: 'closePrivateWindow' } }),
    async enable(pluginId: string, enabled: boolean) {
      if (!list().some(item => item.id === pluginId)) throw Error('Unknown workspace');
      await host.storage({ operation: 'setPluginEnabled', pluginId, enabled });
      await registry.setPluginEnabled(pluginId, enabled);
    },
    async open(pluginId: string, owner: AbortSignal, confirm: ScriptServices['confirm'], initialMedia?: string, onRevoked?: () => void) {
      const entry = entries.find(e => (e.manifest as { id: string }).id === pluginId);
      const item = list().find(record => record.id === pluginId);
      if (!entry || !item?.enabled) throw Error('Workspace unavailable');
      const generalBrowser = registry.browserWorkspace(pluginId) === pluginId;
      if (capabilities?.privateWindow && browser() !== pluginId) throw Error('Workspace unavailable');
      if (initialMedia !== undefined && matchMediaLink(item.manifest.mediaLinks, initialMedia)?.input !== initialMedia) {
        throw Error('Unsupported media address');
      }
      const stage = capabilities && item.manifest.requiredHostCapabilities?.includes('webEngine')
        ? nativeWebStage(pluginId + '::default') : undefined;
      const grant = workspaceGrant(registry, pluginId, owner);
      const { signal } = grant;
      let timer: number | undefined;
      async function verify() {
        await grant.verify(ids => host.storage({ operation: 'pluginGrantStates', pluginIds: ids }) as Promise<PluginGrantState[]>);
        if (!signal.aborted) timer = window.setTimeout(() => void verify().catch(() => {}), 1000);
      }
      let activation: typeof registry | undefined, session: WorkspaceSession | undefined;
      let playback: ((tabId?: string, resume?: boolean) => Promise<void>) | undefined;
      let closing: Promise<void> | undefined;
      function shutdown() {
        return closing ??= (async () => {
          signal.removeEventListener('abort', abort);
          clearTimeout(timer);
          grant.close();
          const disposed = activation?.disposeAll();
          try { await playback?.(); }
          finally {
            try { await disposed; }
            finally { await stage?.close(); }
          }
        })();
      }
      function abort() {
        void shutdown().catch(() => {}).then(() => { if (!owner.aborted) onRevoked?.(); });
      }
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      try {
        if (capabilities?.privateWindow || capabilities?.privateWindows) await verify();
        signal.throwIfAborted();
        await stage?.open();
        signal.throwIfAborted();
        const locale = resolvedUiLocale();
        const viewportPolicy = item.manifest.webMatches && await (await import('@mediamanager/host-core/web-viewport'))
          .compileViewportPolicy(item.manifest.webMatches, name => registry.readPluginTextAsset(pluginId, name),
            item.manifest.authProbe, locale, __MM_SITE_PLAYER__, capabilities?.inlineVideo);
        const browserPolicy: ViewportPolicy | undefined = stage && capabilities?.documentScripts && grant.rules.length
          ? await (await import('@mediamanager/host-core/web-viewport')).compileViewportPolicy(
            grant.rules, grant.read, undefined, locale, __MM_SITE_PLAYER__, capabilities.inlineVideo).catch(() => undefined) : undefined;
        signal.throwIfAborted();
        const nativePlayback = (viewportPolicy ?? browserPolicy)?.playback;
        if (stage && nativePlayback) {
          const [{ viewportPlayback }, { openNative }] = await Promise.all([import('./viewport-playback'), import('./native-library-playback')]);
          signal.throwIfAborted();
          playback = viewportPlayback(stage, nativePlayback, {
            signal, open: openNative, visible: active => document.documentElement.toggleAttribute('data-mm-site-video', active),
          });
        }
        const video = stage && capabilities?.documentScripts && (await import('./viewport-frames')).viewportFrames(stage.exchange, signal, capabilities.webHeadset);
        signal.throwIfAborted();
        const media = stage && video ? viewportMedia(stage.exchange) : undefined;
        const engine = stage && capabilities && await createWebEngine({
          signal,
          frames: video && media ? { ...video.frames, initialization: [media.initialization, video.frames.initialization,
            browserPolicy?.initialization].filter(Boolean).join('\n') } : undefined,
          viewportPolicy,
          onFullscreen: media?.native,
          defaultContentMode: Math.min(screen.width, screen.height) < 600 ? 'mobile' : 'desktop',
          nativeUserAgent: navigator.userAgent,
          performance: !viewportPolicy && capabilities.documentScripts ? browserPerformance(stage.exchange, capabilities.hardwareAcceleration) : undefined,
          request: stage.request,
          namedProfiles: capabilities.namedProfiles,
          webExtensions: capabilities.webExtensions,
          privateProfiles: capabilities.privateProfiles,
          privateWindow: capabilities.privateWindow,
          downloadTargets: capabilities.downloadTargets,
          dataRemoval: capabilities.dataRemoval,
          documentScripts: capabilities.documentScripts ? async (profile, store, lifetime) => {
            const { createScriptProfile } = await import('@mediamanager/host-core/web-scripts');
            signal.throwIfAborted();
            lifetime.throwIfAborted();
            const label = profile.builtInDefault ? message('home:default') :
              profile.ephemeral ? message('workspace:scriptPrivateProfile') : profile.label;
            return createScriptProfile({ ...profile, label }, store, { signal: lifetime, confirm, http: scriptHttp, exchange: stage.exchange });
          } : undefined,
          storage: slot => scopedStorage(host, pluginId, slot),
          playbackPlugins: workspaceEffectStorage(host, pluginId),
          async clear(slotId) { await host.storage({ operation: 'clearScope', pluginId, slotId }); },
        });
        signal.throwIfAborted();
        const { formatLocale, hourCycle } = deviceFormats();
        activation = createPluginRuntimeRegistry([entry], { ...options, locale, formatLocale, hourCycle,
          scopedWebEngine: (owner, slot) => owner === pluginId && slot === 'default' ? engine?.controller : undefined,
        });
        await activation.setPluginEnabled(pluginId, true);
        signal.throwIfAborted();
        session = await activation.openWorkspace(pluginId, initialMedia ? { initialMedia } : {});
        signal.throwIfAborted();
        const playbackProfiles = new Map<string, {
          host: LibraryHost;
          shaderCatalog(): ReturnType<typeof openPluginWorker>;
        }>();
        function playbackProfile(profileId: string) {
          if (!engine || signal.aborted) return;
          const current = playbackProfiles.get(profileId);
          if (current) return current;
          let profile;
          try { profile = engine.playbackProfile(profileId); } catch { return; }
          const bound = workspacePlaybackHost(host, profile, signal);
          let worker: ReturnType<typeof openPluginWorker> | undefined;
          const scope = {
            host: bound,
            shaderCatalog() {
              bound.lifetime.throwIfAborted();
              return worker ??= openPluginWorker(bound, () => { worker = undefined; });
            },
          };
          bound.lifetime.addEventListener('abort', () => {
            playbackProfiles.delete(profileId);
            worker?.close();
          }, { once: true });
          playbackProfiles.set(profileId, scope);
          return scope;
        }
        let visible: string | undefined;
        let clipped: string | undefined;
        return {
          session,
          liveMenus: !!stage && generalBrowser && capabilities?.menuClip === true,
          newPrivateWindow: stage && capabilities?.privateWindows && generalBrowser ?
            () => stage.request<void>({ operation: 'privateWindow' }, signal) : undefined,
          pageTools: generalBrowser ? capabilities?.pageTools : undefined,
          async pageTool(tool: PageTool, tabId: string, url: string) {
            if (!stage || !generalBrowser || !capabilities?.pageTools?.includes(tool)) throw Error('Unavailable');
            // Wait for the menu to release the child surface. A native view
            // can still be hidden while its overlay is being dismissed.
            const end = performance.now() + 2500;
            do {
              await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
              signal.throwIfAborted();
            } while ((clipped || visible !== tabId) && performance.now() < end);
            if (clipped || visible !== tabId) throw Error('Page changed');
            return stage.request<{ png?: string }>({ operation: 'pageTool', tool, tabId, url }, signal);
          },
          async present(next: WebPresentation) {
            if (!engine) return;
            if (stage && next.menuClip && next.bounds && visible && visible === next.tabId) {
              try {
                // Keep the child in sync if the window resizes under a menu.
                // The engine deduplicates unchanged geometry.
                await engine.present(visible, next.bounds, false);
                await stage.request({ operation: 'menuClip', tabId: visible, clip: next.menuClip });
                await playback?.(visible);
                clipped = visible;
                if (!signal.aborted) document.documentElement.setAttribute('data-mm-menu', '');
                return;
              } catch { /* Use the ordinary covered view if native composition is unavailable. */ }
            }
            if (clipped) {
              document.documentElement.removeAttribute('data-mm-menu');
              await stage?.request({ operation: 'menuClip', tabId: clipped, clip: null }).catch(() => {});
              clipped = undefined;
            }
            if (next.occluded || visible !== next.tabId) await playback?.(undefined, !next.pauseMedia && visible === next.tabId);
            visible = undefined;
            // A clipping candidate has bounds even while covered. If clipping
            // fails, never present that geometry as a visible native surface.
            const update = () => engine.present(next.tabId, next.occluded ? undefined : next.bounds, next.occluded);
            if (media) await media.present(next, update);
            else await update();
            if (!next.occluded && !signal.aborted) {
              visible = next.tabId;
              await playback?.(visible);
            }
          },
          pageState: media?.inspect,
          async pageBack(state: PagePresentation) {
            if (await media?.back(state) === 'native' && state.fullscreen && stage) {
              await stage.request({ operation: 'exitFullscreen', tabId: state.tabId });
            }
          },
          downloadTarget: engine?.downloadTarget,
          importUserscript: engine?.importUserscript,
          certificate: engine?.certificate,
          decideCertificate: engine?.decideCertificate,
          scriptCommands: engine?.scriptCommands,
          playbackProfile,
          shaderTarget: video ? video.target : undefined,
          shaderPreferences: engine?.shaderPreferences,
          webDepth: !!capabilities?.webDepth,
          enterHeadset: stage && engine && video && capabilities?.webHeadset ? async (
            profileId: string, tabId: string, mediaKey: string, layout: Record<string, unknown>
          ) => {
            signal.throwIfAborted();
            if (!engine.ownsTab(tabId, profileId) || !(await engine.shaderPreferences(profileId).read()).allowSdr)
              throw Error('SDR output requires consent');
            const frame = await video.space(tabId, mediaKey);
            await media?.transfer(tabId);
            if (!engine.ownsTab(tabId, profileId) || !(await engine.shaderPreferences(profileId).read()).allowSdr)
              throw Error('Tab closed or consent revoked');
            signal.throwIfAborted();
            await stage.enterHeadset({ ...frame, profileId, tabId, layout });
          } : undefined,
          async attachShader(profileId: string, tabId: string) {
            signal.throwIfAborted();
            if (!video || !engine?.ownsTab(tabId, profileId) || !engine.controller.setFrameCaptureTarget) return;
            const result = await engine.controller.setFrameCaptureTarget(tabId, 'webgpu-canvas');
            const target = video.target(tabId);
            if (result.active && target) return { target, release() {
              if (video.target(tabId) === target) video.frames.close(tabId);
            } };
          },
          openDownloadFolder: capabilities?.downloadFolder && generalBrowser ? async (profileId: string, id: string) => {
            signal.throwIfAborted();
            if (!engine) throw Error('Invalid download');
            await engine.openDownloadFolder(profileId, id);
          } : undefined,
          async inspectDownload(row: WorkspaceDownloadItem, operation: SelectedDownload['operation']) {
            signal.throwIfAborted();
            if (!engine) throw Error('Invalid download');
            const selected = await engine.inspectDownload(row, operation);
            signal.throwIfAborted();
            return selected;
          },
          async download(file: SelectedDownload, operation: SelectedDownload['operation']) {
            signal.throwIfAborted();
            if (!engine || !stage) throw Error('Invalid download');
            const { profileId, id, revision } = file;
            const lifetime = AbortSignal.any([signal, file.signal]);
            return engine.useDownload(file, operation, async () => {
              lifetime.throwIfAborted();
              if (operation === 'delete') {
                const state = bookPreferences(engine.readerStorage(profileId, id), 'position');
                await stage.request({ operation: 'deleteDownload', profileId, id, revision }, lifetime);
                lifetime.throwIfAborted();
                await Promise.all([state.clear(), state.direction(undefined)]);
                return;
              }
              const format = operation === 'read' ? bookFormat(file.fileName) : undefined;
              if (operation === 'read' && (!format || file.receivedBytes <= 0)) throw Error('Book no longer available');
              await playback?.();
              lifetime.throwIfAborted();
              if (media) await media.present({ pauseMedia: true, occluded: true }, () => engine.present());
              else await engine.present();
              lifetime.throwIfAborted();
              const resume = () => stage.resume(lifetime);
              if (operation === 'play') {
                await stage.playDownload(profileId, id, revision, lifetime);
                return { kind: 'play' as const, resume, signal: lifetime };
              }
              if (!format) throw Error('Operation unavailable');
              const state = bookPreferences(engine.readerStorage(profileId, id), 'position');
              const bytes = await stage.readBook(profileId, id, file.fileName, file.receivedBytes, revision, lifetime);
              return { kind: 'read' as const, id, name: file.fileName, format, bytes, state, resume, signal: lifetime };
            });
          },
          async close() {
            try { await playback?.(); await session?.dispose(); }
            finally { await shutdown(); }
          },
        };
      } catch (reason) { await shutdown(); throw reason; }
    },
  };
}

export type WorkspaceCatalog = NonNullable<Awaited<ReturnType<typeof nativeWorkspaces>>>;
export type ActiveWorkspace = Awaited<ReturnType<WorkspaceCatalog['open']>>;
