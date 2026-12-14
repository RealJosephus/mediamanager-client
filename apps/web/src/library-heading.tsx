import type { IconName } from '@mediamanager/design-tokens';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { Icon } from './icon';
import './library-heading.css';

export function IconButton({ icon, label, size = 20, className = '', ...props }: {
  icon: IconName; label: string; size?: number;
} & Omit<ComponentProps<'button'>, 'children'>) {
  return <button type="button" className={'mm-icon-button ' + className} aria-label={label} title={label} {...props}>
    <Icon name={icon} size={size} />
  </button>;
}

/** One way out of the current level. A nested view goes back to its parent. */
export function LibraryHeading({ title, subtitle, cover, heading, action, dialog, children }: {
  title: string; subtitle?: string; cover?: ReactNode; heading?: Ref<HTMLHeadingElement>;
  action: { label: string; run: () => void; disabled?: boolean; icon?: 'back' | 'close' | 'down'; ref?: Ref<HTMLButtonElement> };
  dialog?: boolean; children?: ReactNode;
}) {
  const Heading = dialog ? 'h2' : 'h1';
  return <header className="library-page-head">
    <IconButton icon={action.icon ?? 'back'} label={action.label} onClick={action.run}
      disabled={action.disabled} ref={action.ref} className={action.icon === 'close' ? 'dismiss' : 'navigate'} />
    {cover}
    <div className="library-page-title">
      <Heading ref={heading} tabIndex={-1} dir="auto" title={title}>{title}</Heading>
      {subtitle && <bdi title={subtitle}>{subtitle}</bdi>}
    </div>
    {children}
  </header>;
}
