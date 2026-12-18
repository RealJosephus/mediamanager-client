import { formatProgressPercent } from '@mediamanager/i18n';
import { useDeviceFormats } from '@mediamanager/i18n/react';

/** A missing total is indeterminate. Never imply that an unknown-length transfer is complete. */
export function MediaProgress({ label, value, total }: { label: string; value: number; total?: number | null }) {
  const { formatLocale } = useDeviceFormats();
  return <progress className="media-progress" aria-label={label} max={total || undefined} value={total ? value : undefined}
    aria-valuetext={total ? formatProgressPercent(value / total, formatLocale) : undefined} />;
}
