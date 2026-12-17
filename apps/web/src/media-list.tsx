import { Icon } from './icon';
import './media-list.css';

export function ListCreationForm({ label, action, name, rename, create, disabled, busy, maxLength }: {
  label: string; action: string; name: string; rename(value: string): void; create(): void;
  disabled?: boolean; busy?: boolean; maxLength?: number;
}) {
  return <form className="connection-form" onSubmit={event => {
    event.preventDefault();
    if (name.trim() && !disabled && !busy) create();
  }}>
    <label className="login-field">{label}<input type="text" value={name} autoComplete="off" maxLength={maxLength}
      onChange={event => rename(event.currentTarget.value)} disabled={busy} /></label>
    <div className="login-actions">
      <button type="submit" className="primary" disabled={!name.trim() || disabled || busy}>
        <Icon name="plus" size={16} />{action}
      </button>
    </div>
  </form>;
}
