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
