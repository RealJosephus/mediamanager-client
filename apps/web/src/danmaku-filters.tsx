import { useRef, useState } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import { ruleFileLimit, type DanmakuFilterRule } from '@mediamanager/plugin-sdk';
import { ChoiceMenu, PlaybackDelay, PlaybackOptions, SettingSwitch } from './selection-controls';
import { Icon } from './icon';

export { initialDanmakuSettings, type DanmakuSettings } from '@mediamanager/app-state/danmaku';
import { commentDefaults, commentOptions, delayLimit, InvalidRule, InvalidRuleFile, kinds, layoutKeys, layoutLabel,
  modes, previewRules, readSettings, ruleFile, stepOffset, validOffset, type DanmakuSettings } from '@mediamanager/app-state/danmaku';

interface SettingsProps {
  settings: DanmakuSettings; busy: boolean; onChange(next: DanmakuSettings): void;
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
  const picker = useRef(0);
  const layout = settings.layout ?? commentDefaults;
  function apply(raw: unknown) {
    try { const next = readSettings(raw); setImportError(undefined); setInvalid(false); onChange(next); return true; }
    catch { setImportError(undefined); setInvalid(true); return false; }
  }
  function add() {
    const rule = { kind, pattern, enabled: true };
    if (apply({ ...settings, rules: [...settings.rules, rule] })) setPattern(kind === 'mode' ? 'scroll' : '');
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
      else setInvalid(true);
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
    <PlaybackOptions name={group} label={t('danmaku:filter')}>
    <fieldset disabled={busy}>
      <ChoiceMenu label={t('danmaku:filterBy')} value={kind} disabled={busy}
        choices={kinds.map(value => ({ value, label: t(`danmaku:${value}`) }))}
        onChange={value => { setKind(value); setPattern(value === 'mode' ? 'scroll' : ''); }} />
      {kind === 'mode' ? <ChoiceMenu<string> label={t('danmaku:mode')} value={pattern} disabled={busy}
        choices={modes.map(value => ({ value, label: t(`danmaku:${value}`) }))} onChange={setPattern} />
        : <label>{t('danmaku:pattern')}<input value={pattern} maxLength={256}
          onChange={event => setPattern(event.target.value)} /></label>}
      <button type="button" className="secondary" disabled={!pattern.trim()} onClick={add}>{t('danmaku:addRule')}</button>
      <ul>{settings.rules.map(rule => <li key={rule.id}>
        <SettingSwitch label={t(`danmaku:${rule.kind}`) + ' · ' + rule.pattern} checked={rule.enabled}
          onChange={enabled => apply({ ...settings, rules: settings.rules.map(row => row === rule ? { ...row, enabled } : row) })} />
        <button type="button" className="secondary" onClick={() => apply({ ...settings, rules: settings.rules.filter(row => row !== rule) })}>
          {t('danmaku:removeRule')}</button>
      </li>)}</ul>
      <label className="danmaku-file"><Icon name="folder" size={17} />{t('danmaku:import')}<input type="file" accept=".json,application/json" onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; if (file) void importSettings(file);
      }} /></label>
      <button type="button" className="secondary" onClick={exportSettings}>{t('danmaku:export')}</button>
      {preview && <section>
        <p role="status">{t('danmaku:preview', { count: preview.rules.length, offset: preview.offset })}</p>
        <button type="button" className="secondary" onClick={() => setPreview(undefined)}>{t('common:cancel')}</button>
        <button type="button" className="primary" onClick={() => {
          if (apply({ ...settings, rules: preview.rules, offset: preview.offset })) { setPreview(undefined); }
        }}>{t('danmaku:applyImport')}</button>
      </section>}
      {importError && <p role="alert">{importError}</p>}
      {invalid && <p role="alert">{t('danmaku:invalidFilter')}</p>}
    </fieldset>
    </PlaybackOptions>
  </>;
}
