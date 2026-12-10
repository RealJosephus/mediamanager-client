import { useState } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import type { DanmakuFilterRule } from '@mediamanager/plugin-sdk';
import { ChoiceMenu, SettingSwitch } from './selection-controls';

export interface DanmakuSettings { rules: DanmakuFilterRule[]; offset: number }
export const initialDanmakuSettings: DanmakuSettings = { rules: [], offset: 0 };
const kinds = ['keyword', 'regex', 'source', 'mode', 'below-level'] as const;
const modes = ['scroll', 'top', 'bottom'] as const;

function readSettings(raw: unknown): DanmakuSettings {
  const data = raw as Partial<DanmakuSettings> | null;
  if (!data || !Array.isArray(data.rules) || data.rules.length > 64 || typeof data.offset !== 'number'
    || !Number.isFinite(data.offset)) throw new Error('filter');
  const rules = data.rules.map((rule, index) => {
    if (!rule || !kinds.includes(rule.kind) || typeof rule.enabled !== 'boolean'
      || typeof rule.pattern !== 'string' || !rule.pattern.trim() || rule.pattern.length > 256) throw new Error('filter');
    const pattern = rule.pattern.trim();
    if (rule.kind === 'regex') new RegExp(pattern, 'i');
    if (rule.kind === 'mode' && !modes.some(mode => mode === pattern)) throw new Error('filter');
    if (rule.kind === 'below-level' && !/^\d+$/.test(pattern)) throw new Error('filter');
    return { id: String(index), kind: rule.kind, enabled: rule.enabled, pattern };
  });
  return { rules, offset: data.offset };
}

export function DanmakuFilters({ settings, busy, onChange }: {
  settings: DanmakuSettings; busy: boolean; onChange(next: DanmakuSettings): void;
}) {
  const t = useMessages();
  const [kind, setKind] = useState<DanmakuFilterRule['kind']>('keyword');
  const [pattern, setPattern] = useState(''), [invalid, setInvalid] = useState(false);
  const [offsetDraft, setOffsetDraft] = useState<string>();
  function apply(raw: unknown) {
    try { const next = readSettings(raw); setInvalid(false); onChange(next); return true; }
    catch { setInvalid(true); return false; }
  }
  function add() {
    const rule = { kind, pattern, enabled: true };
    if (apply({ ...settings, rules: [...settings.rules, rule] })) setPattern(kind === 'mode' ? 'scroll' : '');
  }
  async function importSettings(file: File) {
    try {
      if (file.size > 64 * 1024) throw new Error('size');
      apply(JSON.parse(await file.text()));
    } catch { setInvalid(true); }
  }
  function exportSettings() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url; link.download = 'danmaku-filters.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <details>
    <summary>{t('danmaku:filter')}</summary>
    <fieldset disabled={busy}>
      <label>{t('danmaku:delay')}<input type="number" step="0.1" value={offsetDraft ?? settings.offset}
        onBlur={() => setOffsetDraft(undefined)} onChange={event => {
          setOffsetDraft(event.target.value);
          if (Number.isFinite(event.target.valueAsNumber)) onChange({ ...settings, offset: event.target.valueAsNumber });
        }} /></label>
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
      <label>{t('danmaku:import')}<input type="file" accept=".json,application/json" onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; if (file) void importSettings(file);
      }} /></label>
      <button type="button" className="secondary" onClick={exportSettings}>{t('danmaku:export')}</button>
      {invalid && <p role="alert">{t('danmaku:invalidFilter')}</p>}
    </fieldset>
  </details>;
}
