import { useRef, useState } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import { ruleFileLimit, type DanmakuFilterRule } from '@mediamanager/plugin-sdk';
import { ChoiceMenu, SettingSwitch } from './selection-controls';
import { Icon } from './icon';

export { initialDanmakuSettings, type DanmakuSettings } from '@mediamanager/app-state/danmaku';
import { commentDefaults, commentOptions, delayLimit, InvalidRule, InvalidRuleFile, kinds, layoutKeys, layoutLabel,
  modes, previewRules, readSettings, ruleFile, stepOffset, validOffset, type DanmakuSettings } from '@mediamanager/app-state/danmaku';

export function DanmakuFilters({ settings, busy, onChange }: {
  settings: DanmakuSettings; busy: boolean; onChange(next: DanmakuSettings): void;
}) {
  const t = useMessages();
  const [kind, setKind] = useState<DanmakuFilterRule['kind']>('keyword');
  const [pattern, setPattern] = useState(''), [invalid, setInvalid] = useState(false);
  const [offsetDraft, setOffsetDraft] = useState<string>();
  const [preview, setPreview] = useState<DanmakuSettings>();
  const [importError, setImportError] = useState<string>();
  const picker = useRef(0);
  const layout = settings.layout ?? commentDefaults;
  const badOffset = offsetDraft !== undefined && (!offsetDraft.trim() || !validOffset(Number(offsetDraft)));
  function step(value: number) {
    setOffsetDraft(undefined);
    onChange({ ...settings, offset: stepOffset(settings.offset, value) });
  }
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
    <details>
      <summary>{t('danmaku:appearance')}</summary>
      {layoutKeys.map(key => <ChoiceMenu<number> key={key} label={t(`danmaku:${key}`)} disabled={busy}
        choices={commentOptions[key].map(value => ({ value, label: layoutLabel(key, value) }))}
        value={layout[key]} onChange={value => onChange({ ...settings, layout: { ...layout, [key]: value } })} />)}
    </details>
    <details>
    <summary>{t('danmaku:filter')}</summary>
    <fieldset disabled={busy}>
      <label>{t('danmaku:delay')}<input type="number" step="0.1" min={-delayLimit} max={delayLimit} aria-invalid={badOffset} value={offsetDraft ?? settings.offset}
        onBlur={() => setOffsetDraft(undefined)} onChange={event => {
          setOffsetDraft(event.target.value);
          if (validOffset(event.target.valueAsNumber)) onChange({ ...settings, offset: event.target.valueAsNumber });
        }} /></label>
      {badOffset && <p role="alert">{t('danmaku:invalidOffset')}</p>}
      <div className="track-delay-actions">
        <button type="button" className="secondary" disabled={settings.offset <= -delayLimit} onClick={() => step(-.5)}>{t('danmaku:earlier')}</button>
        <button type="button" className="secondary" disabled={settings.offset >= delayLimit} onClick={() => step(.5)}>{t('danmaku:later')}</button>
      </div>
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
          if (apply({ ...settings, rules: preview.rules, offset: preview.offset })) { setOffsetDraft(undefined); setPreview(undefined); }
        }}>{t('danmaku:applyImport')}</button>
      </section>}
      {importError && <p role="alert">{importError}</p>}
      {invalid && <p role="alert">{t('danmaku:invalidFilter')}</p>}
    </fieldset>
    </details>
  </>;
}
