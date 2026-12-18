import { formatMeasurement, message } from '@mediamanager/i18n';
import { deviceFormats } from '@mediamanager/i18n/react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import type { RegisteredSourcePluginInfo } from './library.ts';
import { connectionName } from './server-probe.ts';

type Account = Pick<ConnectionSlot, 'serverName' | 'username' | 'reportedServerName' | 'address'>;
type Source = Account & { slotId: string; pluginId?: string };
export type SourceName = ReturnType<typeof sourceNames>;

/** Match the saved name, including trimming and restoring the server's original name. */
export function sourceAlias(slot: Pick<Account, 'serverName' | 'reportedServerName'>) {
  const original = slot.reportedServerName ?? slot.serverName;
  return {
    original,
    value: slot.reportedServerName ? slot.serverName : '',
    changed: (draft: string) => connectionName(original, draft).serverName !== slot.serverName,
  };
}

/** Match the order shown in Sources, independent of filters or connectivity. */
export function sourceRank(index: number) { return String(index + 1); }

export function sourceBadge(sources: readonly Source[], sourceName: SourceName) {
  const distinct = [...new Map(sources.map(source => [source.slotId, source])).values()];
  const marks = distinct.map(source => ({ rank: sourceName(source, 'badge'), symbol: sourceName.symbol(source) }));
  return {
    marks,
    stacked: marks.length > 2,
    title: distinct.map((source, i) => marks[i]!.rank + ' · ' + sourceName(source)).join('\n'),
  };
}

export type SourceBadge = ReturnType<typeof sourceBadge>;

function distinguish(names: readonly string[], locale = deviceFormats().formatLocale) {
  const reserved = new Set(names);
  const counts = new Map<string, number>();
  return names.map(name => {
    if (names.indexOf(name) === names.lastIndexOf(name)) return name;
    let next = counts.get(name) ?? 0;
    let label: string;
    do { label = name + ' · ' + formatMeasurement(++next, locale); } while (reserved.has(label));
    counts.set(name, next);
    reserved.add(label);
    return label;
  });
}

/** Keep the account name visible in pickers and destructive confirmations. */
export function accountChoices(slots: readonly (Account & { slotId: string })[], locale?: string) {
  const labels = distinguish(slots.map(slot => [slot.serverName, slot.username].filter(Boolean).join(' · ')), locale);
  return slots.map((slot, index) => ({ value: slot.slotId, label: labels[index]! }));
}

export type SourceRemoval =
  | { kind: 'slot'; slotId: string; discovery: boolean }
  | { kind: 'plugin'; plugin: RegisteredSourcePluginInfo };

export function sourceRemovalReview(target: SourceRemoval | 'all', slots: readonly Source[], locale?: string): {
  title: string; hint: string; action: string; pluginName?: string;
  accounts: { value: string; label: string; index: number }[];
} {
  // Distinguish identically named accounts before narrowing the list to a single source.
  const accounts = accountChoices(slots, locale).map((choice, index) => ({ ...choice, index }))
    .filter(({ value, index }) => target === 'all' ||
      (target.kind === 'slot' ? target.slotId === value : target.plugin.id === slots[index]!.pluginId));
  const hint = message('library:disableSourceHint');
  if (target === 'all') return { accounts, hint, title: message('library:signOutTitle'), action: message('library:signOut') };
  if (target.kind === 'slot') return {
    accounts, hint: target.discovery ? message('library:disableDiscoveryHint') : hint,
    title: message(target.discovery ? 'common:delete' : 'library:disconnectTitle'),
    action: message(target.discovery ? 'common:delete' : 'library:removeSource'),
  };
  if (target.plugin.directDiscovery) return {
    accounts, hint: message('library:disableDiscoveryHint'), action: message('library:blockPlugin'),
    title: message('library:disableDiscoveryTitle', { name: target.plugin.name }),
  };
  return { accounts, hint, pluginName: target.plugin.name,
    title: message('library:disableSourceTitle'), action: message('library:disableSourceConfirm') };
}

/** Short labels for the current scope and title-specific source menus. */
export function sourceLabels(sources: readonly (Account & { title?: string })[], locale?: string) {
  return distinguish(sources.map(source => {
    const sameName = sources.filter(other => other.serverName === source.serverName);
    if (sameName.length < 2) return source.serverName;
    const repeated = sameName.filter(other => other.username === source.username).length > 1;
    return [source.serverName, source.username, repeated && source.title].filter(Boolean).join(' · ');
  }), locale);
}

/** Resolve cards and notices against the whole scope, including unavailable profiles. */
export function sourceNames(slots: readonly Source[], locale?: string, plugins: readonly { id: string; sourceMark?: string }[] = []) {
  const labels = sourceLabels(slots, locale);
  const compact = slots.map(slot => {
    if (!slot.address || slot.reportedServerName) return slot.serverName;
    try {
      const suffix = ' (' + new URL(slot.address).host + ')';
      return slot.serverName.endsWith(suffix) ? slot.serverName.slice(0, -suffix.length) || slot.serverName : slot.serverName;
    } catch { return slot.serverName; }
  });
  const bySlot = new Map(slots.map((slot, index) => {
    const name = labels[index]!;
    const short = compact[index]!;
    const symbol = plugins.find(plugin => plugin.id === slot.pluginId)?.sourceMark;
    return [slot.slotId, { name, badge: sourceRank(index), compact: short, symbol }] as const;
  }));
  const resolve = (slot: Source, display: 'name' | 'badge' | 'compact' = 'name') =>
    bySlot.get(slot.slotId)?.[display] ?? slot.serverName;
  return Object.assign(resolve, { symbol: (slot: Source) => bySlot.get(slot.slotId)?.symbol });
}
