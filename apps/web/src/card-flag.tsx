import { useMessages } from '@mediamanager/i18n/react';
import { Icon } from './icon';
import './card-flag.css';

export function CardFlag({ played, unplayedCount }: { played?: boolean; unplayedCount?: number }) {
  const t = useMessages();
  if (played) return <span className="card-flag"><Icon name="check" size={14} /></span>;
  return unplayedCount ? <span className="card-flag count" title={t('catalog:unplayed') + ' · ' + unplayedCount}>
    {unplayedCount}
  </span> : null;
}

export function watchedPercent({ position, duration }: { position: number; duration?: number }) {
  return duration && duration > 0 && position > 0 ? Math.min(100, 100 * position / duration) : 0;
}

export function CardProgress({ percent }: { percent: number }) {
  return percent > 0 ? <span className="card-progress-track" aria-hidden="true">
    <span className="card-progress" style={{ width: percent + '%' }} />
  </span> : null;
}
