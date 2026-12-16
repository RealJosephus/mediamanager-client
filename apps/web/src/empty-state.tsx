import type { IconName } from '@mediamanager/design-tokens';
import type { ReactNode } from 'react';
import { Icon } from './icon';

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
