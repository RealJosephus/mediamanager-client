import { formatMeasurement } from '@mediamanager/i18n';
import { deviceFormats } from '@mediamanager/i18n/react';
import type { ConnectionSlot } from '@mediamanager/host-core';

type Account = Pick<ConnectionSlot, 'serverName' | 'username'>;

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
