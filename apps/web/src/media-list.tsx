import type { ReactNode } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import { Icon } from './icon';
import { IconButton } from './library-heading';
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
  return <div className="list-tools" role="group" aria-label={title}>
    {children}
    {move && <>
      <IconButton icon="up" label={t('catalog:playlistMoveUp')} disabled={disabled || !move.up} onClick={move.up} />
      <IconButton icon="down" label={t('catalog:playlistMoveDown')} disabled={disabled || !move.down} onClick={move.down} />
    </>}
    {remove && <IconButton icon="trash" label={remove.label} disabled={disabled} onClick={remove.run} />}
  </div>;
}
