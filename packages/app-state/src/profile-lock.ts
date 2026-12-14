import type { ConnectionSlot } from '@mediamanager/host-core';
import { useRef, useState } from 'react';
import type { ConnectionOverview } from './home.ts';
import type { createLibraryHub } from './library.ts';

type Hub = ReturnType<typeof createLibraryHub>;
type LockState = Pick<ConnectionOverview, 'locked' | 'protectedSlots'>;
type Request = { slot: ConnectionSlot; action: 'enable' | 'disable' | 'unlock'; select: boolean };
export type ProfileRenewal = ConnectionSlot & { selectAfterSignIn?: boolean };
type Result = Awaited<ReturnType<Hub['unlockProfile']>>;
const actions = {
  enable: { title: 'library:enableProfileLock', hint: 'library:profileLockHint' },
  disable: { title: 'library:disableProfileLock', hint: 'library:profileDisableHint' },
  unlock: { title: 'library:unlockProfile', hint: 'library:profileUnlockHint' },
} as const;
const errors = {
  rejected: 'library:profilePinInvalid', unsupported: 'library:profilePinUnsupported', unconfigured: 'library:profilePinMissing',
  failure: 'library:requestError',
} as const;

export function useProfileLock<T>(locks: LockState | undefined,
  check: (id: string, pin: string | null, unlock: boolean) => Promise<Result>,
  read: (select?: string) => Promise<T>, apply: (next: T, select: boolean) => void) {
  const [request, setRequest] = useState<Request>();
  const [pin, setPin] = useState('');
  const [error, setError] = useState<keyof typeof errors>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  function close() {
    if (sending.current) return;
    setRequest(undefined); setPin(''); setError(undefined);
  }
  function isLocked(id: string) { return !!locks?.locked?.includes(id); }
  function enabled(id: string) { return !!locks?.protectedSlots?.includes(id); }
  function open(slot: ConnectionSlot, select = false) {
    if (sending.current) return;
    setPin(''); setError(undefined);
    setRequest({ slot, select, action: isLocked(slot.slotId) ? 'unlock' : enabled(slot.slotId) ? 'disable' : 'enable' });
  }
  async function submit() {
    if (!request || sending.current || (!pin && request.action !== 'disable')) return;
    sending.current = true;
    setBusy(true); setPin(''); setError(undefined);
    try {
      const result = await check(request.slot.slotId, request.action === 'disable' ? null : pin, request.action === 'unlock');
      if (result !== 'accepted') { setError(result); return; }
      const next = await read(request.select ? request.slot.slotId : undefined);
      setRequest(undefined);
      apply(next, request.select);
    } catch { setError('failure'); }
    finally { sending.current = false; setBusy(false); }
  }
  const prompt = request && { ...request, ...actions[request.action], error: error && errors[error], pin,
    edit(value: string) { setPin(value); setError(undefined); },
    busy, ready: !busy && (request.action === 'disable' || !!pin), close, submit };
  const sensitive = !!request || !!locks?.protectedSlots?.some(id => !isLocked(id));
  return { isLocked, enabled, sensitive, open, prompt };
}
