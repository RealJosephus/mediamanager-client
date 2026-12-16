import { useId } from 'react';

export function SettingSwitch({ label, checked, disabled, onChange, description, badge }: {
  badge?: string;
  label: string; description?: string; checked: boolean; disabled?: boolean; onChange(value: boolean): void;
}) {
  const id = useId();
  return <button type="button" className="setting-switch" role="switch" aria-checked={checked} aria-labelledby={id}
    aria-describedby={description ? id + '-description' : undefined} disabled={disabled} aria-disabled={disabled || undefined}
    onClick={() => { if (!disabled) onChange(!checked); }}>
    <span>{badge && <><bdi className="source-number" dir="ltr">{badge}</bdi>{' '}</>}<span id={id}>{label}</span>{description && <small id={id + '-description'}>{description}</small>}</span>
    <span className="switch-track" aria-hidden="true" />
  </button>;
}
