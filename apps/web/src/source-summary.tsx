import { sourceRank } from '@mediamanager/app-state/accounts';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';

export function sourceSubtitle(t: ReturnType<typeof useMessages>, slot: ConnectionSlot, preferred?: string) {
  return [slot.username, slot.slotId === preferred && t('home:preferred'), slot.isApiKeyAdmin && t('home:admin')]
    .filter(Boolean).join(' · ');
}

export function SourceSummary({ slot, index, preferred, id }: {
  slot: ConnectionSlot; index?: number; preferred?: string; id?: string;
}) {
  const subtitle = sourceSubtitle(useMessages(), slot, preferred);
  return <>
    {index !== undefined && <bdi dir="ltr" className="source-number">{sourceRank(index)}</bdi>}
    <span id={id} className="mm-scope-item-text mm-source-meta">
      <bdi className="mm-scope-item-title" title={slot.reportedServerName ?? slot.serverName}>{slot.serverName}</bdi>
      {subtitle && <small className="mm-scope-item-sub" title={subtitle}><bdi>{subtitle}</bdi></small>}
    </span>
  </>;
}
