import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import { ruleFileLimit, type DanmakuFilterRule } from '@mediamanager/plugin-sdk';
import { ChoiceMenu, PlaybackDelay, PlaybackOptions, revealPlayerSection, SettingSwitch } from './selection-controls';
import { Icon } from './icon';
import { IconButton } from './library-heading';
import { Confirmation } from './modal';

export { initialDanmakuSettings, type DanmakuSettings } from '@mediamanager/app-state/danmaku';
import { commentDefaults, commentOptions, delayLimit, InvalidRule, InvalidRuleFile, kinds, layoutKeys, layoutLabel,
  modes, previewRules, readSettings, ruleFile, stepOffset, validOffset, type DanmakuSettings } from '@mediamanager/app-state/danmaku';

interface SettingsProps {
  settings: DanmakuSettings; busy: boolean; onChange(next: DanmakuSettings): void;
}

export function CommentFeedback({ id, role = 'alert', children }: { id?: string; role?: 'alert' | 'status'; children: string }) {
  const message = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const node = message.current;
    if (node) revealPlayerSection(node, 'nearest');
  }, [children]);
  return <p ref={message} id={id} role={role}>{children}</p>;
}

export function DanmakuFile({ label, accept, busy, onSelect }: {
  label: string; accept: string; busy: boolean; onSelect(file: File): void;
}) {
  return <label className="secondary danmaku-file">
    <Icon name="folder" size={17} />{label}
    <input type="file" accept={accept} disabled={busy} onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (file) onSelect(file);
    }} />
  </label>;
}

export function DanmakuDelay({ settings, busy, onChange }: SettingsProps) {
  const t = useMessages(), [draft, setDraft] = useState<string>();
  const invalid = draft !== undefined && (!draft.trim() || !validOffset(Number(draft)));
  const clear = () => setDraft(undefined);
  function setOffset(offset: number) {
    clear();
    onChange({ ...settings, offset });
  }
  return <fieldset disabled={busy}>
    <PlaybackDelay label={t('danmaku:delay')} increment={.5} step={.1} min={-delayLimit} max={delayLimit}
      decrease={{ label: t('danmaku:earlier'), press: settings.offset <= -delayLimit ? undefined : () => setOffset(stepOffset(settings.offset, -.5)) }}
      increase={{ label: t('danmaku:later'), press: settings.offset >= delayLimit ? undefined : () => setOffset(stepOffset(settings.offset, .5)) }}
      reset={() => setOffset(0)} cancel={invalid ? clear : undefined} onBlur={clear}
      value={draft ?? settings.offset} aria-invalid={invalid} error={invalid ? t('danmaku:invalidOffset') : undefined}
      onChange={event => {
        const { value, valueAsNumber } = event.currentTarget;
        setDraft(value);
        if (validOffset(valueAsNumber)) onChange({ ...settings, offset: valueAsNumber });
      }} />
  </fieldset>;
}

export function DanmakuFilters({ settings, busy, group, onChange }: SettingsProps & { group: string }) {
  const t = useMessages();
  const [kind, setKind] = useState<DanmakuFilterRule['kind']>('keyword');
  const [pattern, setPattern] = useState(''), [invalid, setInvalid] = useState(false);
  const [preview, setPreview] = useState<DanmakuSettings>();
  const [importError, setImportError] = useState<string>();
  const picker = useRef(0), field = useRef<HTMLInputElement>(null);
  const filters = useRef<HTMLDetailsElement>(null), restore = useRef<HTMLElement | null>(null);
  const errorId = useId();
  useLayoutEffect(() => {
    if (busy) return;
    const target = restore.current;
    restore.current = null;
    if (target?.isConnected && document.activeElement === document.body && filters.current?.open &&
        filters.current.closest('[data-player-drawer=open]')) target.focus();
  }, [busy, settings]);
  const layout = settings.layout ?? commentDefaults;
  function apply(raw: unknown) {
    let next: DanmakuSettings;
    try { next = readSettings(raw); }
    catch { setImportError(undefined); setInvalid(true); return false; }
    // Applying rules disables controls while the worker filters the timeline. Firefox drops their focus.
    restore.current = preview ? filters.current?.querySelector<HTMLInputElement>('input[type=file]') ?? null
      : document.activeElement instanceof HTMLElement && filters.current?.contains(document.activeElement) ? document.activeElement : null;
    setImportError(undefined); setInvalid(false); onChange(next); return true;
  }
  function add() {
    if (busy || !pattern.trim()) return;
    const rule = { kind, pattern, enabled: true };
    if (apply({ ...settings, rules: [...settings.rules, rule] })) setPattern(kind === 'mode' ? 'scroll' : '');
    field.current?.focus({ preventScroll: true });
  }
  function changePattern(value: string) {
    setPattern(value); setInvalid(false); setImportError(undefined);
  }
  function remove(rule: DanmakuFilterRule, index: number, row: HTMLElement) {
    // Rule IDs are regenerated from their position. Keep the next action reachable after removal.
    if (index === settings.rules.length - 1) {
      const previous = row.previousElementSibling?.querySelector<HTMLButtonElement>('.mm-icon-button');
      (previous ?? field.current ?? row.closest('details')?.querySelector('summary'))?.focus();
    }
    apply({ ...settings, rules: settings.rules.filter(item => item !== rule) });
  }
  async function importSettings(file: File) {
    const id = ++picker.current;
    setPreview(undefined); setImportError(undefined); setInvalid(false);
    try {
      if (file.size > ruleFileLimit) throw new Error('size');
      const next = previewRules(await file.text());
      if (id === picker.current) setPreview(next);
    } catch (reason) {
      if (id !== picker.current) return;
      if (reason instanceof InvalidRule) setImportError(t('danmaku:invalidRule', { number: reason.number }));
      else if (reason instanceof InvalidRuleFile) setImportError(t('danmaku:invalidFileLine', { number: reason.line }));
      else if (reason instanceof Error && reason.message === 'size') setImportError(t('danmaku:tooLarge'));
      else setImportError(t('danmaku:invalidFilter'));
    }
  }
  function exportSettings() {
    const url = URL.createObjectURL(new Blob([ruleFile(settings)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url; link.download = 'danmaku-filters.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <>
    <PlaybackOptions name={group} label={t('danmaku:appearance')}>
      <div className="track-group">
        {layoutKeys.map(key => <ChoiceMenu<number> key={key} label={t(`danmaku:${key}`)} inlineLabel={t(`danmaku:${key}`)}
          hideLabel disabled={busy} choices={commentOptions[key].map(value => ({ value, label: layoutLabel(key, value) }))}
          value={layout[key]} onChange={value => onChange({ ...settings, layout: { ...layout, [key]: value } })} />)}
      </div>
    </PlaybackOptions>
    <PlaybackOptions ref={filters} name={group} label={t('danmaku:filter')}>
      <form className="danmaku-form" onSubmit={event => { event.preventDefault(); add(); }}>
        <ChoiceMenu label={t('danmaku:filterBy')} value={kind} disabled={busy}
          choices={kinds.map(value => ({ value, label: t(`danmaku:${value}`) }))}
          onChange={value => { setKind(value); changePattern(value === 'mode' ? 'scroll' : ''); }} />
        {kind === 'mode' ? <ChoiceMenu<string> label={t('danmaku:mode')} value={pattern} disabled={busy}
          choices={modes.map(value => ({ value, label: t(`danmaku:${value}`) }))} onChange={changePattern} />
          : <label>{t('danmaku:pattern')}<input ref={field} value={pattern} maxLength={256} readOnly={busy}
            aria-invalid={invalid} aria-describedby={invalid ? errorId : undefined} enterKeyHint="done"
            inputMode={kind === 'below-level' ? 'numeric' : 'text'} onChange={event => changePattern(event.currentTarget.value)} /></label>}
        {invalid && <CommentFeedback id={errorId}>{t('danmaku:invalidFilter')}</CommentFeedback>}
        <button type="submit" className="secondary" disabled={busy || !pattern.trim()}>
          <Icon name="plus" size={17} />{t('danmaku:addRule')}
        </button>
      </form>
      {!!settings.rules.length && <ul className="danmaku-rules">{settings.rules.map((rule, index) => {
        const mode = rule.kind === 'mode' && modes.find(value => value === rule.pattern);
        const label = t(`danmaku:${rule.kind}`) + ' · ' + (mode ? t(`danmaku:${mode}`) : rule.pattern);
        return <li key={rule.id}>
          <SettingSwitch label={label} checked={rule.enabled} disabled={busy}
            onChange={enabled => apply({ ...settings, rules: settings.rules.map(row => row === rule ? { ...row, enabled } : row) })} />
          <IconButton icon="trash" size={18} label={t('danmaku:removeRule')} aria-description={label}
            aria-disabled={busy} onClick={event => remove(rule, index, event.currentTarget.parentElement!)} />
        </li>;
      })}</ul>}
      <div className="danmaku-actions">
        <DanmakuFile label={t('danmaku:import')} accept=".json,application/json" busy={busy} onSelect={importSettings} />
        <button type="button" className="secondary" disabled={busy} onClick={exportSettings}>
          <Icon name="download" size={17} />{t('danmaku:export')}
        </button>
      </div>
      {importError && <CommentFeedback>{importError}</CommentFeedback>}
    </PlaybackOptions>
    {preview && <Confirmation title={t('danmaku:import')} onCancel={() => setPreview(undefined)} busy={busy}
      action={{ label: t('danmaku:applyImport'), run: () => {
        if (apply({ ...settings, rules: preview.rules, offset: preview.offset })) setPreview(undefined);
      } }}>
      <p>{t('danmaku:preview', { count: preview.rules.length, offset: preview.offset })}</p>
    </Confirmation>}
  </>;
}
