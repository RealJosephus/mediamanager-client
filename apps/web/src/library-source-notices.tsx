import type { LibraryHome } from '@mediamanager/app-state/home';
import { useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useRef } from 'react';
import type { CatalogActions } from './catalog-card';
import { CatalogNotice, EmptyState } from './empty-state';
import { focusAndReveal } from './gamepad-navigation';

type Failure = LibraryHome['failed'][number];

export function SourceNotices({ home, actions, failures, standalone }: {
  home: LibraryHome; actions: CatalogActions; failures: Failure[]; standalone?: boolean;
}) {
  const t = useMessages(), { recovery, busy } = actions;
  const retry = useRef<{ button: HTMLButtonElement; slot: string; root: Element }>(undefined);
  useLayoutEffect(() => {
    const target = retry.current;
    if (!target || target.button.isConnected || busy || home.pending.some(slot => slot.slotId === target.slot)) return;
    retry.current = undefined;
    if (!target.root.isConnected || document.activeElement !== document.body) return;
    const next = target.root.querySelector<HTMLElement>('.source-actions button:enabled, .catalog-grid .card-link:enabled') ??
      target.root.querySelector<HTMLElement>('.catalog-search input') ??
      target.root.closest('.home-shell')?.querySelector<HTMLElement>('.home-bar nav [aria-current=page]');
    if (next && next.getClientRects().length) focusAndReveal(next);
  });
  const offline = failures.filter(slot => !home.scope.locked?.includes(slot.slotId) &&
    slot.error !== 'unauthorized' && slot.error !== 'forbidden' && slot.error !== 'identity-mismatch' && slot.error !== 'configuration-changed');
  return failures.map(slot => {
    const grouped = !standalone && offline.includes(slot);
    if (grouped && slot !== offline[0]) return null;
    const locked = home.scope.locked?.includes(slot.slotId);
    const expired = slot.error === 'unauthorized';
    const needsIdentity = locked || expired || !!home.scope.accessFailures?.[slot.slotId];
    const name = locked ? [slot.serverName, slot.username].filter(Boolean).join(' · ') : home.sourceName(slot);
    const pending = (grouped ? offline.some(row => row.retrying) : slot.retrying) || busy && retry.current?.slot === slot.slotId;
    const message = t(locked ? 'library:profileLocked' : expired ? 'library:expired' :
      slot.error === 'identity-mismatch' ? 'library:differentIdentity' : slot.error === 'forbidden' ? 'library:forbidden' : 'library:requestError');
    const signIn = recovery && <button className={needsIdentity ? 'primary' : 'secondary'} disabled={busy || slot.retrying}
      onClick={() => recovery.reconnect(slot)}>{t(locked ? 'library:unlockProfile' : 'home:reconnect')}</button>;
    const controls = <div className="source-actions" aria-busy={!!pending}>
      {needsIdentity ? signIn : <>
        <button className="primary" aria-disabled={busy || pending || undefined} onClick={event => {
          if (busy || pending) return;
          const button = event.currentTarget, root = button.closest('.catalog-view, .home-shell');
          if (root) retry.current = { button, slot: slot.slotId, root };
          (recovery?.retry ?? home.refresh)();
        }} onBlur={event => { if (event.relatedTarget) retry.current = undefined; }}>
          {t(pending ? 'library:connecting' : 'home:retry')}
        </button>
        {!grouped && signIn}
      </>}
    </div>;
    return standalone ? <EmptyState key={slot.slotId} icon={needsIdentity ? 'lock' : 'server'} title={name} hint={message}>
      {controls}
    </EmptyState> : <CatalogNotice key={slot.slotId} className="source-notice"
      message={grouped ? t('library:sourceUnavailable', { names: offline.map(row => home.sourceName(row)).join(', ') }) : <><bdi>{name}</bdi> · {message}</>}>
      {controls}
    </CatalogNotice>;
  });
}
