import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pairingImage } from './device-qr.ts';
import { message } from '@mediamanager/i18n';
import type { SourceDeviceApproval } from '@mediamanager/plugin-sdk';
import type { ConnectionSlot } from '@mediamanager/host-core';
import type { ConnectSlotRequest, DeviceSignInChallenge } from './library.ts';

export function deviceApprovalLabel(rule?: SourceDeviceApproval) {
  if (!rule?.length) return message('library:deviceSignInCode');
  return rule.input === 'numeric'
    ? message('library:deviceSignInDigits', { length: rule.length })
    : message('library:deviceSignInCharacters', { length: rule.length });
}

interface DeviceSignInHost {
  beginDeviceSignIn(input: ConnectSlotRequest): Promise<DeviceSignInChallenge>;
  pollDeviceSignIn(id: string): Promise<ConnectionSlot | undefined>;
  cancelDeviceSignIn(id: string): Promise<void>;
}

function waitForPoll(delay: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) { resolve(); return; }
    const timerId = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
    function finish() {
      clearTimeout(timerId);
      signal.removeEventListener('abort', finish);
      resolve();
    }
  });
}

export function useDeviceSignIn() {
  const [challenge, setChallenge] = useState<DeviceSignInChallenge>();
  const attempt = useRef<AbortController | null>(null);
  const cancel = useCallback(() => { attempt.current?.abort(); }, []);
  useEffect(() => cancel, [cancel]);

  async function connect(host: DeviceSignInHost, input: ConnectSlotRequest) {
    if (attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    const { signal } = controller;
    let active: DeviceSignInChallenge | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    let cancellation: Promise<void> | undefined;
    const cancelAtHost = () => {
      if (active) cancellation ??= host.cancelDeviceSignIn(active.id).catch(() => undefined);
    };
    signal.addEventListener('abort', cancelAtHost, { once: true });
    try {
      active = await host.beginDeviceSignIn(input);
      if (signal.aborted) return;
      setChallenge(active);
      expiryTimer = setTimeout(() => { expired = true; controller.abort(); }, Math.max(0, active.expiresAtMs - Date.now()));
      while (!signal.aborted) {
        await waitForPoll(active.pollIntervalMs, signal);
        if (signal.aborted) break;
        const slot = await host.pollDeviceSignIn(active.id);
        if (slot) return slot;
      }
      if (expired) throw new Error('device-sign-in-expired');
    } catch (error) {
      if (expired) throw new Error('device-sign-in-expired');
      if (!signal.aborted) throw error;
    } finally {
      clearTimeout(expiryTimer);
      signal.removeEventListener('abort', cancelAtHost);
      cancelAtHost();
      await cancellation;
      attempt.current = null;
      setChallenge(undefined);
    }
  }

  const image = useMemo(() => challenge?.qrUrl && pairingImage(challenge.qrUrl), [challenge?.qrUrl]);
  return { challenge, cancel, connect, image };
}
