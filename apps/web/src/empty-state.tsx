import type { IconName } from '@mediamanager/design-tokens';
import { useMessages } from '@mediamanager/i18n/react';
import type { ReactNode, Ref } from 'react';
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

export function LoadButton({ label, pending, load, ref, compactIcon }: {
  label: string; pending?: boolean; load(): void; ref?: Ref<HTMLButtonElement>; compactIcon?: IconName;
}) {
  const t = useMessages();
  return <button ref={ref} type="button" className="secondary mm-load-button"
    aria-disabled={pending || undefined} aria-busy={pending || undefined}
    aria-label={pending ? t('library:loading') : compactIcon ? label : undefined} title={compactIcon ? label : undefined}
    onClick={() => { if (!pending) load(); }}>
    {compactIcon && <Icon name={compactIcon} size={18} />}<bdi>{label}</bdi>
  </button>;
}

export function RetryNotice({ message, retry, pending, className, emptyIcon, hint, ref }: {
  message: string; retry(): void; pending?: boolean; className?: string; emptyIcon?: IconName; hint?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  const t = useMessages();
  const action = <LoadButton ref={ref} compactIcon="reload" label={t('common:retry')} pending={pending} load={retry} />;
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
