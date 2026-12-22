import { invoke } from '@tauri-apps/api/core';
import { extensionLabels } from '@mediamanager/i18n';
import { StageCoordinator, type StageBackend } from '@mediamanager/app-state/render-stage';

const stages = new StageCoordinator();
let pending: Promise<unknown> = Promise.resolve();

/** Serialize bridge commands with ownership changes, including queries that return after navigation. */
export function runNative<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation, operation);
  pending = result;
  return result;
}

const local: StageBackend = { kind: 'native-mpv', leave: () => invoke<void>('stop') };
const headset: StageBackend = { kind: 'openxr', leave() { throw new Error('Return from headset view first'); } };
interface PanelState { title: string | null; immersiveActive?: boolean; libraryMovieActive?: boolean }

const panelOwnsStage = () => !stages.active || stages.active === local || stages.active === headset;

async function observe<T extends PanelState>(mountedControls?: number) {
  let status = await invoke<T>('playback_status', mountedControls === undefined ? undefined : { mountedControls });
  if (status.libraryMovieActive) {
    // A replacement WebView cannot adopt the previous library worker's source session.
    await invoke('stop');
    status = await invoke<T>('playback_status');
  }
  // The host can open a startup file and Android can restore a player before the WebView exists.
  await stages.synchronize(status.immersiveActive ? headset : status.title ? local : undefined);
  return status;
}

export function readPanelStatus<T extends PanelState>(mountedControls?: number) {
  return runNative(async () => panelOwnsStage() ? observe<T>(mountedControls) : undefined);
}

export function panelCommand<T extends PanelState>(name: string, args?: Record<string, unknown>) {
  return runNative(async () => {
    if (!panelOwnsStage()) throw new Error('The playback surface is in use');
    if (stages.active === headset && (await observe<T>()).immersiveActive) throw new Error('Return from headset view first');
    if (name === 'stop' && stages.active === local) await stages.release(local);
    else await invoke(name, args);
    // enter_immersive atomically pauses the flat player or restores it if launching the Activity fails.
    return observe<T>();
  });
}

export function leaveLocalStage() {
  return runNative(async () => {
    if (!panelOwnsStage()) return;
    try { await observe(); }
    catch {
      // Some document providers report a persistent selection error until stop or the next pick.
      await invoke('stop');
      await stages.synchronize();
      return;
    }
    await stages.switchTo('idle');
  });
}

export function nativeWebStage(scope: string) {
  let suspended: AbortSignal | undefined;
  let inline: (() => Promise<void>) | undefined;
  async function stopInline() {
    const stop = inline;
    inline = undefined;
    await stop?.();
  }
  let reading: StageBackend | undefined;
  const request = <T>(command: Record<string, unknown>) => invoke<T>('web_engine', {
    request: command.operation === 'extensions' ? { ...command, extensionLabels: extensionLabels() } : command,
  });
  const owner: StageBackend = {
    kind: 'web-engine',
    enter: () => request<void>({ operation: 'begin', scope }),
    async leave() {
      try { await stopInline(); }
      finally { await request<void>({ operation: 'shutdown' }); }
    },
  };
  function revoke() {
    const active = suspended;
    // Queue the return before the profile's native partition can be erased.
    void runNative(async () => {
      if (active && suspended === active) await resume();
    }).catch(() => { /* An already closed workspace cannot be presented. */ });
  }
  async function suspend(lifetime: AbortSignal, target: StageBackend) {
    suspended = lifetime;
    reading = target === local ? undefined : target;
    lifetime.addEventListener('abort', revoke, { once: true });
    await stages.synchronize(target);
    if (lifetime.aborted) {
      await resume();
      lifetime.throwIfAborted();
    }
  }
  async function resume() {
    if (!suspended || (!panelOwnsStage() && stages.active !== reading)) throw Error('This stage has closed');
    if (stages.active === headset && (await observe()).immersiveActive) throw Error('Return from headset view first');
    if (stages.active === local) await stages.release(local);
    // Verify that the retained native owner is still there before switching the React surface.
    await request({ operation: 'present', pauseMedia: true, occluded: true });
    await stages.synchronize(owner);
    suspended.removeEventListener('abort', revoke);
    reading = undefined;
    suspended = undefined;
  }
  return {
    open: () => runNative(async () => {
      if (panelOwnsStage()) await observe();
      await stages.switchTo(owner);
    }),
    request: <T>(command: Record<string, unknown>, signal?: AbortSignal) => {
      const send = async () => {
        signal?.throwIfAborted();
        if (stages.active !== owner) throw Error('This stage has closed');
        return request<T>(command);
      };
      // The decoder can be waiting for network data. Keep navigation, tab
      // changes and geometry responsive while it owns only the video layer.
      return inline && !suspended ? send() : runNative(send);
    },
    // The site retains its webview and owns this one decoder until the
    // document changes. Late commands from an old clock never reach a new one.
    inlineMovie(open: () => Promise<void>, close: () => Promise<void>): ReturnType<typeof nativeMovieStage> {
      const current = () => stages.active === owner && !suspended && inline === close;
      return {
        open: signal => runNative(async () => {
          signal.throwIfAborted();
          if (stages.active !== owner || suspended) throw Error('Inactive site');
          await stopInline();
          inline = close;
          try { await open(); }
          catch (reason) { await stopInline(); throw reason; }
        }),
        command: operation => runNative(async () => { if (current()) await operation(); }),
        observe: read => runNative(async () => { if (current()) await read(); }),
        requestHeadset: async () => { throw Error('Inline player unavailable in headset'); },
        close: () => runNative(async () => { if (current()) await stopInline(); }),
      };
    },
    // A renderer waiting on page load must not block a stage change. Tab
    // keys are unique and the document nonce invalidates late replies.
    async exchange(tabId: string, text: string) {
      if (stages.active !== owner) throw Error('This stage has closed');
      const { message } = await request<{ message?: string }>({ operation: 'scriptExchange', tabId, text });
      return message;
    },
    async enterHeadset(data: Record<string, unknown>) {
      if (stages.active !== owner || suspended) throw Error('This stage has closed');
      // The activity result resolves on return. Do not lock the stage queue
      // while a page can navigate, crash or lose authorization.
      await request<void>({ ...data, operation: 'webHeadset' });
    },
    readBook: (profileId: string, id: string, fileName: string, expectedBytes: number, revision: string, lifetime: AbortSignal) => runNative(async () => {
      lifetime.throwIfAborted();
      if (stages.active !== owner || suspended) throw Error('This stage has closed');
      const reader: StageBackend = { kind: 'web-media' };
      await stopInline();
      lifetime.throwIfAborted();
      await suspend(lifetime, reader);
      return {
        size: expectedBytes,
        read: (offset: number, length: number, signal: AbortSignal) => runNative(async () => {
          lifetime.throwIfAborted();
          signal.throwIfAborted();
          if (reading !== reader || stages.active !== reader) throw Error('Book closed');
          const { data } = await request<{ data: string }>({
            operation: 'readBookRange', profileId, id, fileName, expectedBytes, revision, offset, length,
          });
          lifetime.throwIfAborted();
          signal.throwIfAborted();
          const raw = atob(data);
          if (raw.length !== length) throw Error('Incomplete file');
          const result = new Uint8Array(length);
          for (let i = 0; i < length; i++) result[i] = raw.charCodeAt(i);
          return result;
        }),
      };
    }),
    playDownload: (profileId: string, id: string, revision: string, lifetime: AbortSignal) => runNative(async () => {
      lifetime.throwIfAborted();
      if (stages.active !== owner || suspended) throw Error('This stage has closed');
      await stopInline();
      lifetime.throwIfAborted();
      try { await request({ operation: 'playDownload', profileId, id, revision }); }
      catch (reason) {
        // A failed native open may already have attached a decoder.
        await invoke('stop');
        throw reason;
      }
      await suspend(lifetime, local);
    }),
    resume: (lifetime: AbortSignal) => runNative(async () => {
      if (suspended !== lifetime) throw Error('This transfer has closed');
      await resume();
    }),
    close: () => runNative(async () => {
      if (suspended && (panelOwnsStage() || stages.active === reading)) {
        if (stages.active === local) await stages.release(local);
        if (reading) await stages.release(reading);
        reading = undefined;
        suspended.removeEventListener('abort', revoke);
        suspended = undefined;
        await request({ operation: 'shutdown' });
      } else await stages.release(owner);
    }),
  };
}

export function nativeMovieStage(open: () => Promise<void>, close: () => Promise<void>) {
  const backend: StageBackend = {
    kind: 'native-mpv',
    async enter() {
      try { await open(); }
      catch (error) {
        await close();
        throw error;
      }
    },
    leave: close,
  };
  const immersive: StageBackend = { kind: 'openxr', leave: close };
  const ownsStage = () => stages.active === backend || stages.active === immersive;
  return {
    open: (signal: AbortSignal) => runNative(async () => {
      signal.throwIfAborted();
      await stages.switchTo(backend);
    }),
    command: (operation: () => Promise<void>) => runNative(async () => {
      if (stages.active === backend) await operation();
    }),
    observe: (read: () => Promise<boolean>) => runNative(async () => {
      if (!ownsStage()) return;
      const owner = await read() ? immersive : backend;
      if (stages.active !== owner) await stages.synchronize(owner);
    }),
    // Android validates the media revision again after model installation. Stop must be able to revoke it mid-download.
    requestHeadset: (operation: () => Promise<void>) => runNative(async () => {
      if (stages.active !== backend) throw new Error('The playback surface is in use');
      return { result: operation() };
    }).then(request => request.result),
    close: () => runNative(async () => { if (ownsStage()) await stages.release(stages.active!); }),
  };
}
