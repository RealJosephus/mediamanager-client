import { useSyncExternalStore } from 'react';
import type { SourceSoundCommand } from '@mediamanager/plugin-sdk';
import { maximumPlaybackRate } from '@mediamanager/host-core/player-osd';
export { maximumPlaybackRate, rateSteps } from '@mediamanager/host-core/player-osd';

/** Missing channels are unsupported. Volume is the player's gain in percent. */
export interface PlaybackLevels { rate?: number; volume?: number; muted?: boolean }
export type LevelChannel = keyof PlaybackLevels;
export type LevelWrite = (key: LevelChannel, value: number) => void | Promise<void>;
type Snapshot = PlaybackLevels & { failed?: LevelChannel; boosting?: boolean };

const channels = ['rate', 'volume', 'muted'] as const;
function valid(key: LevelChannel, value: unknown, maximum: number) {
  return key === 'muted' ? typeof value === 'boolean' :
    typeof value === 'number' && Number.isFinite(value) && (key === 'rate'
      ? value >= 0.5 && value <= maximum : value >= 0 && value <= 100);
}

/** Keep writes ordered on a single decoder. Sliding while the bridge is busy replaces only the pending value. */
export function playbackLevels(initial: PlaybackLevels, maximum: number, write: LevelWrite) {
  maximum = Math.min(maximumPlaybackRate, maximum);
  let confirmed: PlaybackLevels = {}, snapshot: Snapshot = {};
  const listeners = new Set<() => void>();
  const pending = new Map<LevelChannel, number | boolean>();
  let saving: Promise<void> | undefined;
  let hold: { rate: number } | undefined;
  function notify(next: Snapshot) {
    const boosting = !!hold && next.failed !== 'rate';
    if (channels.every(key => snapshot[key] === next[key]) && snapshot.failed === next.failed && !!snapshot.boosting === boosting) return;
    snapshot = { ...next };
    if (boosting) snapshot.boosting = true;
    else delete snapshot.boosting;
    for (const listener of listeners) listener();
  }
  function refresh(values: PlaybackLevels) {
    if (saving || pending.size) return;
    confirmed = {};
    for (const key of channels) if (valid(key, values[key], maximum)) confirmed = { ...confirmed, [key]: values[key] };
    notify({ ...confirmed, failed: snapshot.failed });
  }
  refresh(initial);
  async function apply() {
    while (pending.size) {
      const [key, value] = pending.entries().next().value!;
      pending.delete(key);
      if (confirmed[key] === value) continue;
      try {
        await write(key, Number(value));
        confirmed = { ...confirmed, [key]: value };
      } catch {
        if (!pending.has(key)) notify({ ...snapshot, [key]: confirmed[key], failed: key });
      }
    }
    saving = undefined;
  }
  function update(patch: PlaybackLevels) {
    let next = snapshot;
    for (const key of channels) {
      let value = patch[key];
      if (value === undefined || snapshot[key] === undefined || !valid(key, value, maximum)) continue;
      if (key === 'rate' && hold) {
        hold.rate = Number(value);
        value = Math.min(maximum, hold.rate * 2);
      }
      if (value !== snapshot[key]) {
        next = { ...next, [key]: value, failed: undefined };
        pending.set(key, value);
      }
    }
    if (!saving && pending.size) saving = Promise.resolve().then(apply);
    notify(next);
    return saving ?? Promise.resolve();
  }
  return {
    maximum, refresh, update,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    read: () => snapshot,
    saved(): PlaybackLevels {
      const { rate, muted, volume } = snapshot;
      return { rate: hold?.rate ?? rate, muted, volume };
    },
    volume(percent: number) {
      if (snapshot.volume === undefined || !Number.isFinite(percent)) return;
      return update({ volume: Math.max(0, Math.min(100, Math.round(percent))), muted: false });
    },
    unmute() {
      if (snapshot.muted === undefined) return;
      return update({ muted: false, volume: snapshot.volume === 0 ? 5 : undefined });
    },
    toggleMute() {
      return snapshot.muted || snapshot.volume === 0 ? this.unmute() : update({ muted: true });
    },
    stepRate(delta: number) {
      const rate = hold?.rate ?? snapshot.rate;
      if (rate === undefined) return;
      return update({ rate: Math.max(0.5, Math.min(maximum, rate + delta)) });
    },
    hold() {
      if (hold || snapshot.rate === undefined || maximum < 2) return;
      const saved = { rate: snapshot.rate };
      hold = saved;
      void update(saved);
      return () => {
        if (hold !== saved) return;
        hold = undefined;
        void update(saved);
      };
    },
  };
}
export type LevelController = ReturnType<typeof playbackLevels>;
/** Use the same decoder write queue as the local controls. */
export async function applySoundCommand(controller: LevelController, command: SourceSoundCommand) {
  const { volume, muted } = controller.read();
  if (command.type === 'volume' || command.type === 'volume-up' || command.type === 'volume-down') {
    if (volume === undefined) throw Error('unavailable');
    if (command.type === 'volume' && (!Number.isInteger(command.level) || command.level < 0 || command.level > 100)) throw Error('invalid-setting');
    await controller.volume(command.type === 'volume' ? command.level : volume + (command.type === 'volume-up' ? 5 : -5));
  } else {
    if (muted === undefined) throw Error('unavailable');
    if (command.type === 'mute') await controller.update({ muted: true });
    else if (command.type === 'unmute') await controller.unmute();
    else if (command.type === 'toggle-mute') await controller.toggleMute();
    else throw Error('invalid-setting');
  }
  const failed = controller.read().failed;
  if (failed === 'volume' || failed === 'muted') throw Error('unavailable');
}
const empty = playbackLevels({}, 0, () => {});
export function usePlaybackLevels(controller: LevelController = empty) {
  return useSyncExternalStore(controller.subscribe, controller.read, controller.read);
}
