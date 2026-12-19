import type { IconName } from '@mediamanager/design-tokens';
import { useMessages } from '@mediamanager/i18n/react';
import { useId, type ReactNode, type Ref } from 'react';
import { revealFocused } from './gamepad-navigation';
import { Icon } from './icon';

export function InlineError({ id, children, role = 'alert' }: { id: string; children: ReactNode; role?: 'alert' | 'status' }) {
  return <span className="mm-inline-error" role={role} id={id}><Icon name="warning" size={14} /><span>{children}</span></span>;
}

export function CatalogNotice({ message, messageId, pending, className, children, role = 'status' }: {
  message: ReactNode; messageId?: string; pending?: boolean; className?: string; children: ReactNode; role?: 'status' | 'alert';
}) {
  return <div role={role} className={className ? 'catalog-notice ' + className : 'catalog-notice'} aria-busy={pending}
    onFocus={event => {
      // Tab reveals just the button. Keep its description above the fixed navigation too.
      if (event.target.matches(':focus-visible') && !event.target.closest('dialog')) revealFocused(event.target);
    }}>
    <span id={messageId}>{message}</span>
    {children}
  </div>;
}

export function LoadButton({ label, pending, disabled, load, ref, compactIcon, describedBy, primary }: {
  label: string; pending?: boolean; disabled?: boolean; load(): void; ref?: Ref<HTMLButtonElement>; compactIcon?: IconName; describedBy?: string;
  primary?: boolean;
}) {
  const t = useMessages();
  return <button ref={ref} type="button" className={(primary ? 'primary' : 'secondary') + ' mm-load-button'} disabled={disabled}
    aria-disabled={pending || undefined} aria-busy={pending || undefined} aria-describedby={describedBy}
    aria-label={pending ? t('library:loading') : compactIcon ? label : undefined} title={compactIcon ? label : undefined}
    onClick={() => { if (!pending) load(); }}>
    {compactIcon && <Icon name={compactIcon} size={18} />}<bdi>{label}</bdi>
  </button>;
}

export function RetryNotice({ message, retry, pending, disabled, className, emptyIcon, hint, actionLabel, ref }: {
  message: string; retry(): void; pending?: boolean; disabled?: boolean; className?: string; emptyIcon?: IconName; hint?: string; actionLabel?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  const t = useMessages(), id = useId();
  const action = <LoadButton ref={ref} disabled={disabled} compactIcon="reload" describedBy={emptyIcon ? undefined : id}
    label={actionLabel ?? t('common:retry')} pending={pending} load={retry} />;
  return emptyIcon ? <EmptyState role="alert" icon={emptyIcon} title={message} hint={hint}>{action}</EmptyState> :
    <CatalogNotice role="alert" className={className} pending={pending} message={message} messageId={id}>{action}</CatalogNotice>;
}

export function PageFooter({ more, loading, error, retry, load, disabled, retryLabel, emptyIcon, className, ref }: {
  more: boolean; loading: boolean; error?: string; retry(): void; load(): void; disabled?: boolean;
  retryLabel?: string; emptyIcon?: IconName; className?: string; ref?: Ref<HTMLButtonElement>;
}) {
  const t = useMessages();
  if (error) return <RetryNotice ref={ref} message={error} pending={loading} retry={retry} actionLabel={retryLabel}
    emptyIcon={more ? undefined : emptyIcon} className={className} disabled={disabled} />;
  if (more) return <LoadButton ref={ref} label={t('home:more')} pending={loading} load={load} disabled={disabled} />;
  return loading ? <p role="status">{t('library:loading')}</p> : null;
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
