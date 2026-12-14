import { formatMeasurement } from '@mediamanager/i18n';
import { deviceFormats } from '@mediamanager/i18n/react';
import type { ConnectionSlot } from '@mediamanager/host-core';

type Account = Pick<ConnectionSlot, 'serverName' | 'username' | 'reportedServerName' | 'address'>;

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
export function sourceNames(slots: readonly (Account & { slotId: string })[], locale?: string) {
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
    // Narrow badges truncate at the end. Put the distinguishing part first.
    const prefix = slot.serverName + ' · ';
    const short = compact[index]!;
    const badge = name.startsWith(prefix) ? name.slice(prefix.length) + ' · ' + short :
      compact.indexOf(short) === compact.lastIndexOf(short) ? short : name;
    return [slot.slotId, { name, badge }] as const;
  }));
  return (slot: Account & { slotId: string }, display: 'name' | 'badge' = 'name') =>
    bySlot.get(slot.slotId)?.[display] ?? slot.serverName;
}
