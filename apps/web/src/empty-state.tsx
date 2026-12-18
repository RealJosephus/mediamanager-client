import type { IconName } from '@mediamanager/design-tokens';
import { useMessages } from '@mediamanager/i18n/react';
import type { ReactNode } from 'react';
import { Icon } from './icon';

export function RetryNotice({ message, retry, pending, className }: {
  message: string; retry(): void; pending?: boolean; className?: string;
}) {
  const t = useMessages();
  return <div role="alert" className={className ? 'catalog-notice ' + className : 'catalog-notice'} aria-busy={pending}>
    <span>{message}</span>
    <button className="secondary" aria-disabled={pending || undefined} onClick={() => { if (!pending) retry(); }}>
      {t(pending ? 'library:loading' : 'common:retry')}
    </button>
  </div>;
}

export function EmptyState({ icon, title, hint, children, role = 'status' }: {
  icon: IconName; title: string; hint?: string; children?: ReactNode; role?: 'status' | 'alert';
}) {
  return <div className="mm-empty-state" role={role}>
    <Icon name={icon} size={32} />
    <strong>{title}</strong>
    {hint && <span dir="auto">{hint}</span>}
    {children}
  </div>;
}
