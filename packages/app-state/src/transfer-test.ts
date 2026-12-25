import type { ConnectionSlot } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState } from 'react';
import { accountChoices } from './accounts.ts';
import { tierKeys, type TransferResult } from './quality-preferences.ts';

export interface TransferTester {
  testTransfer(slotId: string, id: string): Promise<TransferResult>;
  cancelTransferTest(slotId: string, id: string): Promise<void>;
}

let sequence = 0;
type Operation = { slotId: string; scope: string; cancel(): void };
type Outcome = { scope: string; result?: TransferResult };

export function useTransferTest(client: TransferTester, eligible: readonly ConnectionSlot[], locale: string) {
  const t = useMessages();
  const accounts = eligible.filter(slot => slot.capabilities.includes('transferTest'));
  const scope = JSON.stringify(accounts.map(slot => [slot.slotId, slot.pluginId, slot.serverId, slot.userId, slot.deviceId]));
  const [results, setResults] = useState(new Map<string, Outcome>());
  const [busy, setBusy] = useState<string>();
  const current = useRef<Operation | undefined>(undefined);

  useEffect(() => {
    setResults(new Map());
    setBusy(undefined);
    return () => {
      const active = current.current;
      current.current = undefined;
      active?.cancel();
    };
  }, [scope]);

  function run(slotId: string) {
    if (current.current) {
      if (current.current.slotId !== slotId || current.current.scope !== scope) return;
      current.current.cancel();
      current.current = undefined;
      setBusy(undefined);
      return;
    }
    const id = Date.now().toString(36) + '-' + (++sequence).toString(36);
    const operation = { slotId, scope, cancel() { void client.cancelTransferTest(slotId, id).catch(() => {}); } };
    current.current = operation;
    setBusy(slotId);
    setResults(old => { const next = new Map(old); next.delete(slotId); return next; });
    const finish = (result?: TransferResult) => {
      if (current.current !== operation) return;
      current.current = undefined;
      setBusy(undefined);
      setResults(old => new Map(old).set(slotId, { scope, result }));
    };
    void client.testTransfer(slotId, id).then(finish, () => finish());
  }

  return accountChoices(accounts, locale).map(({ label, value }) => {
    const active = busy === value;
    const outcome = results.get(value);
    const completed = outcome?.scope === scope;
    const result = completed ? outcome.result : undefined;
    const format = (number: number) => new Intl.NumberFormat(locale, { maximumSignificantDigits: 3 }).format(number);
    const status = active ? t('library:transferRunning') : result ? t('library:transferResult', {
      speed: format(result.bitsPerSecond / 1000000), size: format(result.bytes / 1048576),
    }) : completed ? t('library:transferFailed') : undefined;
    const action = active ? t('common:cancel') : completed && !result ? t('common:retry') : t('library:transferStart');
    const suggestion = result?.videoTier && t('library:transferSuggestion', { tier: t(tierKeys[result.videoTier]) });
    return { slotId: value, label, action, status, suggestion, failed: completed && !result && !active,
      disabled: !!busy && !active, press: () => run(value) };
  });
}
