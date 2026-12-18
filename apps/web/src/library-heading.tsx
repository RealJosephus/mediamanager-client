import { useMessages } from '@mediamanager/i18n/react';
import { navigationLabels } from '@mediamanager/app-state/back-stack';
import type { ComponentProps, ReactNode, Ref } from 'react';
import { Icon } from './icon';
import './library-heading.css';

export function IconButton({ icon, label, size = 20, className = '', badge, caption, ...props }: {
  icon: ComponentProps<typeof Icon>['name']; label: string; size?: number;
  badge?: ReactNode; caption?: string;
} & Omit<ComponentProps<'button'>, 'children'>) {
  const blocked = props['aria-disabled'] === true || props['aria-disabled'] === 'true';
  return <button type="button" className={'mm-icon-button ' + className} aria-label={label} title={label} {...props}
    onClick={blocked ? event => { event.preventDefault(); event.stopPropagation(); } : props.onClick}>
    <Icon name={icon} size={size} />
    {caption && <span className="mm-icon-caption" dir="auto">{caption}</span>}
    {badge}
  </button>;
}

/** One way out of the current level. A nested view goes back to its parent. */
export function LibraryHeading({ ref, id, title, titleControl, subtitle, cover, heading, action, catalog, dialog, children }: {
  ref?: Ref<HTMLElement>; id?: string;
  title: string; titleControl?: ReactNode; subtitle?: ReactNode; cover?: ReactNode; heading?: Ref<HTMLHeadingElement>;
  action: { label?: string; run: () => void; disabled?: boolean; icon?: keyof typeof navigationLabels; ref?: Ref<HTMLButtonElement> };
  catalog?: 'browse' | 'search'; dialog?: boolean; children?: ReactNode;
}) {
  const t = useMessages();
  const Heading = dialog ? 'h2' : 'h1';
  const { icon = 'back' } = action;
  const dismiss = icon === 'close';
  const button = <IconButton icon={icon} onClick={action.run} disabled={action.disabled} ref={action.ref}
    className={dismiss ? 'dismiss' : 'navigate'}
    label={action.label ?? t(navigationLabels[icon])} />;
  const label = <Heading id={id} ref={heading} tabIndex={heading ? -1 : undefined} dir={titleControl ? undefined : 'auto'}
    aria-label={titleControl ? title : undefined} title={title}>{titleControl ?? title}</Heading>;
  return <header ref={ref} className={catalog ? 'catalog-heading' : 'library-page-head'} data-search={catalog === 'search' || undefined}>
    {!dismiss && button}
    {cover}
    {catalog ? label : <div className="library-page-title">
      {label}
      {typeof subtitle === 'string' && subtitle ? <bdi title={subtitle}>{subtitle}</bdi> : subtitle}
    </div>}
    {children}
    {dismiss && button}
  </header>;
}
