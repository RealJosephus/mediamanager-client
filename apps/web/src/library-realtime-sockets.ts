import type { LibraryRealtimeNotice } from '@mediamanager/app-state/realtime-sockets';
export { createRealtimeSockets } from '@mediamanager/app-state/realtime-sockets';
import type { RealtimeSlot } from '@mediamanager/app-state/library';
export type { LibraryRealtimeNotice, RealtimeSlot };

export const realtimeChannelName = 'mediamanager.library.realtime-events';
export type RealtimeRelay = LibraryRealtimeNotice | { type: 'probe'; slotId: string } | { type: 'retire'; slotId: string };
export type RealtimeRequest =
  | { type: 'slots'; slots: readonly RealtimeSlot[] }
  | { type: 'claim' | 'release'; slotId: string }
  | { type: 'ping'; sequence: number }
  | { type: 'close' };
export type GroupClaim = { type: 'claim'; slotId: string; granted: boolean };
export type WorkerReply = LibraryRealtimeNotice | GroupClaim | { type: 'ready' } | { type: 'pong'; sequence: number };
