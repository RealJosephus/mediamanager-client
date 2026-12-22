import { useId, type ComponentProps } from 'react';
import { InlineError } from './empty-state';
import { SettingSwitch } from './setting-switch';
import { Icon } from './icon';
import './media-list.css';

type ListIcon = ComponentProps<typeof Icon>['name'];

export function ListOption({ icon, label, detail, action, ...props }: {
  icon: ListIcon; label: string; detail?: string; action?: ListIcon;
} & ComponentProps<'button'>) {
  return <button type="button" className="member member-option" aria-label={label}
    aria-description={props['aria-label'] ? undefined : detail} {...props}>
    <Icon name={icon} size={18} />
    <span><bdi>{label}</bdi>{detail && <small dir="auto">{detail}</small>}</span>
    {action && <Icon name={action} size={18} />}
  </button>;
}

export function ListCreationForm({ label, action, name, rename, create, disabled, busy, maxLength, autoFocus, error, metadataToggle }: {
  label: string; action: string; name: string; rename(value: string): void; create(): void;
  metadataToggle?: ComponentProps<typeof SettingSwitch>;
  disabled?: boolean; busy?: boolean; maxLength?: number; autoFocus?: boolean; error?: string;
}) {
  const feedback = useId();
  return <form className="connection-form list-creation" onSubmit={event => {
    event.preventDefault();
    if (name.trim() && !disabled && !busy) create();
  }}>
    <label className="login-field">{label}<input type="text" value={name} autoComplete="off" maxLength={maxLength} autoFocus={autoFocus}
      aria-describedby={error ? feedback : undefined} onChange={event => rename(event.currentTarget.value)} disabled={busy} /></label>
    {metadataToggle && <SettingSwitch {...metadataToggle} disabled={disabled || busy} />}
    <div className="login-actions">
      <button type="submit" className="primary" disabled={!name.trim() || disabled || busy} aria-describedby={error ? feedback : undefined}>
        <Icon name="plus" size={16} />{action}
      </button>
    </div>
    {error && <InlineError id={feedback}>{error}</InlineError>}
  </form>;
}
