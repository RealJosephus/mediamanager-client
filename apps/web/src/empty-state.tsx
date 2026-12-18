import type { IconName } from '@mediamanager/design-tokens';
import { useMessages } from '@mediamanager/i18n/react';
import type { ReactNode } from 'react';
import { Icon } from './icon';

export function InlineError({ id, children, role = 'alert' }: { id: string; children: string; role?: 'alert' | 'status' }) {
  return <span className="mm-inline-error" role={role} id={id}><Icon name="warning" size={14} /><span>{children}</span></span>;
}

export function CatalogNotice({ message, pending, className, children, role = 'status' }: {
  message: ReactNode; pending?: boolean; className?: string; children: ReactNode; role?: 'status' | 'alert';
}) {
  return <div role={role} className={className ? 'catalog-notice ' + className : 'catalog-notice'} aria-busy={pending}>
    <span>{message}</span>
    {children}
  </div>;
}

export function RetryNotice({ message, retry, pending, className, emptyIcon, hint }: {
  message: string; retry(): void; pending?: boolean; className?: string; emptyIcon?: IconName; hint?: string;
}) {
  const t = useMessages();
  const action = <button className="secondary" aria-disabled={pending || undefined} aria-busy={pending || undefined}
    onClick={() => { if (!pending) retry(); }}>{t(pending ? 'library:loading' : 'common:retry')}</button>;
  return emptyIcon ? <EmptyState role="alert" icon={emptyIcon} title={message} hint={hint}>{action}</EmptyState> :
    <CatalogNotice role="alert" className={className} pending={pending} message={message}>{action}</CatalogNotice>;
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
