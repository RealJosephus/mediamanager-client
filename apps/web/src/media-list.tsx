import type { ReactNode } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import { MoreActions, type MenuAction } from './selection-controls';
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

export function ListItemTools({ title, move, remove, disabled, children }: {
  title: string; move?: { up?: () => void; down?: () => void };
  remove?: { label: string; run(): void }; disabled?: boolean; children?: ReactNode;
}) {
  const t = useMessages();
  const actions: MenuAction[] = [];
  const movable = move?.up || move?.down ? move : undefined;
  if (movable) actions.push(
    { icon: 'up', label: t('catalog:playlistMoveUp'), run: movable.up },
    { icon: 'down', label: t('catalog:playlistMoveDown'), run: movable.down },
  );
  if (remove) actions.push({ icon: 'trash', ...remove, danger: true });
  if (!actions.length) return null;
  return <div className="list-tools" role="group" aria-label={title}>
    {movable && children}
    {actions.map(({ icon, label, run }) => <IconButton key={icon} className="list-action" icon={icon} label={label}
      disabled={disabled || !run} onClick={run} />)}
    <MoreActions title={title} actions={actions} disabled={disabled} className="list-more" />
  </div>;
}
