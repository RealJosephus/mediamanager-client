import type { IconName } from '@mediamanager/design-tokens';
import type { ReactNode } from 'react';
import { Icon } from './icon';

export function EmptyState({ icon, title, hint, children }: {
  icon: IconName; title: string; hint?: string; children?: ReactNode;
}) {
  return <div className="mm-empty-state" role="status">
    <Icon name={icon} size={32} />
    <strong>{title}</strong>
    {hint && <span>{hint}</span>}
    {children}
  </div>;
}
