import { invoke } from '@tauri-apps/api/core';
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
interface PanelState { title: string | null; immersiveActive?: boolean }

const panelOwnsStage = () => !stages.active || stages.active === local || stages.active === headset;

async function observe<T extends PanelState>() {
  const status = await invoke<T>('playback_status');
  // The host can open a startup file and Android can restore a player before the WebView exists.
  await stages.synchronize(status.immersiveActive ? headset : status.title ? local : undefined);
  return status;
}

export function readPanelStatus<T extends PanelState>() {
  return runNative(async () => panelOwnsStage() ? observe<T>() : undefined);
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
  return {
    open: (signal: AbortSignal) => runNative(async () => {
      signal.throwIfAborted();
      await stages.switchTo(backend);
    }),
    command: (operation: () => Promise<void>) => runNative(async () => {
      if (stages.active === backend) await operation();
    }),
    close: () => runNative(async () => { await stages.release(backend); }),
  };
}
