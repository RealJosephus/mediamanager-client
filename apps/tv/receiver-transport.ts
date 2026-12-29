import type { SourceDeviceCommand } from '@mediamanager/plugin-sdk';
import type { ReceiverTracks } from '@mediamanager/app-state/playback-receiver';
import { skipTarget } from '../../packages/host-core/osd/controls.mjs';

type Seek = Extract<SourceDeviceCommand, { type: 'seek' | 'seek-relative' | 'rewind' | 'fast-forward' }>;
type Target = ReturnType<typeof skipTarget>;

export interface ReceiverDisplay {
  revision: number;
  inactive: boolean;
  show(): void;
  hide?(): void;
  statistics(): void;
}

export function receiverDisplayRevision(state: { trackRevision?: number; ended: boolean; pictureInPictureActive?: boolean; error?: string } | undefined,
  receiver: boolean, audio: boolean, blocked: boolean) {
  if (receiver && !audio && !blocked && state?.trackRevision && state.trackRevision > 0
      && !state.error && !state.ended && !state.pictureInPictureActive)
    return state.trackRevision;
}

/** Keep the same track object across clock ticks. A capability change
 * retires the old callbacks, including commands already in the socket queue. */
export function receiverVideoTracks(tracks: ReceiverTracks, revision: number, current: () => ReceiverDisplay | undefined) {
  let published: ReceiverTracks | undefined;
  function display() {
    const active = current();
    return active?.revision === revision ? active : undefined;
  }
  return () => {
    const view = display();
    if (!view) { published = undefined; return tracks; }
    if (published && !!published.toggleControls === !!view.hide) return published;
    const next: ReceiverTracks = {
      ...tracks,
      toggleStatistics() {
        const active = display();
        if (published !== next || !active) return;
        active.inactive = false;
        active.show();
        active.statistics();
      },
    };
    if (view.hide) next.toggleControls = () => {
      const active = display();
      if (published !== next || !active?.hide) return;
      // Two frames can be delivered before the next React commit.
      active.inactive = !active.inactive;
      if (active.inactive) active.hide();
      else active.show();
    };
    return published = next;
  };
}

// Several commands can be waiting when the TV first publishes the decoder.
// Retiring the binding must also retire work that has not reached it yet.
export function receiverCommands<T>(bind: (send: (command: T) => Promise<void>) => () => void,
  apply: (command: T) => void | Promise<void>) {
  let active = true;
  let pending = Promise.resolve();
  const detach = bind(command => {
    const result = pending.then(() => { if (active) return apply(command); });
    pending = result.catch(() => {});
    return result;
  });
  return () => { active = false; detach(); };
}

// Use a fresh native clock. The previous seek can still be in the demuxer
// while the next relative command is already waiting on the socket.
export async function seekReceiver(command: Seek, options: {
  revision: number; back: number; forward: number; pending: { current: Target | null };
  active(): boolean;
  clock(): Promise<{ trackRevision?: number; time: number; duration: number; seekable?: boolean; error?: string }>;
  seek(revision: number, target: number): Promise<boolean>;
  reposition?(target: number): void;
  beginSeek?(): () => void;
  rewound(seconds: number): void;
}) {
  const { revision, pending, active } = options;
  const clock = await options.clock();
  if (!active() || !revision || clock.trackRevision !== revision || clock.error) throw Error('configuration-changed');
  const { duration, time } = clock;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(time) || time < 0 ||
      !options.reposition && clock.seekable === false) throw Error('unavailable');
  const absolute = command.type === 'seek';
  const delta = absolute ? command.position - time : command.type === 'seek-relative' ? command.offset :
    command.type === 'rewind' ? -options.back : options.forward;
  if (!Number.isFinite(delta) || absolute && (command.position < 0 || command.position > duration)) throw Error('position');
  const point = skipTarget(absolute ? null : pending.current, time, duration, delta, Date.now());
  if (absolute) point.target = command.position;
  else if (point.target === point.base) return;
  pending.current = point;
  try {
    if (options.reposition) return options.reposition(point.target);
    const done = options.beginSeek?.();
    try {
      if (!await options.seek(revision, point.target)) throw Error('configuration-changed');
    } finally { done?.(); }
  } catch (error) {
    if (pending.current === point) pending.current = null;
    throw error;
  }
  if (active() && !absolute && point.target < point.base) options.rewound(point.base - point.target);
}
