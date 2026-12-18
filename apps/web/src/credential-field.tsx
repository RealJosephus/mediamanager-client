import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useId, useState, type InputHTMLAttributes } from 'react';
import { Icon } from './icon';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'id' | 'type'> & {
  label: string;
  kind: 'username' | 'password' | 'secret';
  issue?: string;
};

export function FieldError({ id, children }: { id: string; children: string }) {
  return <span className="server-address-error" role="alert" id={id}><Icon name="warning" size={14} /><span>{children}</span></span>;
}

export function CredentialField({ kind, label, issue, ...input }: Props) {
  const t = useMessages(), id = useId(), [visible, reveal] = useState(false);
  useEffect(() => { if (input.disabled || issue) reveal(false); }, [input.disabled, issue]);
  const password = kind === 'password', shown = password && visible && !input.disabled;
  const action = t(shown ? 'library:hidePassword' : 'library:showPassword');
  return <div className="login-field">
    <label htmlFor={id}>{label}</label>
    <div className={password ? 'login-secret' : undefined}>
      <input {...input} id={id} type={kind === 'username' || shown ? 'text' : 'password'}
        autoCapitalize="none" spellCheck={false} enterKeyHint={kind === 'username' ? 'next' : 'go'}
        aria-invalid={issue ? true : undefined} aria-describedby={issue ? id + '-error' : undefined} />
      {password && <button type="button" disabled={input.disabled} title={action} aria-controls={id}
        onMouseDown={event => event.preventDefault()} onClick={() => reveal(!visible)}>
        <Icon name={shown ? 'eye-off' : 'eye'} size={18} /><span className="sr-only">{action}</span>
      </button>}
    </div>
    {issue && <FieldError id={id + '-error'}>{issue}</FieldError>}
  </div>;
}
