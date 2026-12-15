import type { WebsiteLanguages, WorkspaceAction } from '@mediamanager/plugin-sdk';
import { message as t, resolvedUiLocale } from '@mediamanager/i18n';
import { useMemo, useRef, useState } from 'react';
import { Icon } from './icon';
import { SettingSwitch } from './selection-controls';
import type { Execute } from './workspace-chrome';

// Common language and region tags are browseable. Searching for an explicit
// tag also supports script variants outside the built-in list.
const catalogue = `
  aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz
  ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik
  io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml
  mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd
  se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi
  vo wa wo xh yi yo za zh zu fil yue yue-HK cmn
  zh-CN zh-HK zh-MO zh-SG zh-TW zh-Hans zh-Hant en-US en-GB en-AU en-CA en-IN en-NZ en-SG en-ZA
  fr-FR fr-CA fr-BE fr-CH de-DE de-AT de-CH es-ES es-MX es-419 es-AR es-US pt-PT pt-BR ar-EG ar-SA
  it-IT it-CH ja-JP ko-KR nl-NL nl-BE hi-IN he-IL ru-RU uk-UA tr-TR sv-SE pl-PL sr-Cyrl sr-Latn
`.trim().split(/\s+/);

function languageOptions(locale: string) {
  const names = new Intl.DisplayNames(locale, { type: 'language', languageDisplay: 'standard', fallback: 'none' });
  const english = new Intl.DisplayNames('en', { type: 'language', languageDisplay: 'standard' });
  const describe = (tag: string) => names.of(tag) || english.of(tag) || tag;
  const tags = Intl.getCanonicalLocales(catalogue).filter(tag => describe(tag) !== tag);
  const collator = new Intl.Collator(locale);
  tags.sort((a, b) => collator.compare(describe(a), describe(b)));
  const items = tags.map(tag => {
    const native = new Intl.DisplayNames(tag, { type: 'language', languageDisplay: 'standard' }).of(tag);
    return { tag, search: [tag, describe(tag), english.of(tag), native].join(' ').toLowerCase() };
  });
  return { describe, items };
}

export function WebsiteLanguageSettings({ languages, submit, run }: {
  languages: WebsiteLanguages; submit: WorkspaceAction; run: Execute;
}) {
  const locale = resolvedUiLocale();
  const { describe, items } = useMemo(() => languageOptions(locale), [locale]);
  const { tags, followInterface } = languages;
  const [query, search] = useState<string>();
  const [moving, setMoving] = useState<number>();
  const [target, setTarget] = useState<number>();
  const [saving, busy] = useState(false);
  const add = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const term = query?.trim().toLowerCase().replaceAll('_', '-') ?? '';
  const matches = items.filter(item => !tags.includes(item.tag) && item.search.includes(term)).map(item => item.tag);
  if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(term) && term.length <= 63) {
    try {
      const language = new Intl.Locale(term);
      const tag = language.baseName;
      if (language.toString() === tag && describe(language.language) !== language.language && !tags.includes(tag)) {
        const index = matches.indexOf(tag);
        if (index >= 0) matches.splice(index, 1);
        matches.unshift(tag);
      }
    } catch { /* Continue matching names while the user is typing. */ }
  }

  function cancel() {
    search(undefined);
    requestAnimationFrame(() => add.current?.focus());
  }
  async function save(next: readonly string[]) {
    if (saving) return;
    busy(true);
    try {
      if (await run({ ...submit, payload: { tags: next } }) && query !== undefined) cancel();
    } finally { busy(false); }
  }
  function move(from: number, to: number) {
    if (from === to || to < 0 || to >= tags.length) return;
    const next = [...tags];
    next.splice(to, 0, ...next.splice(from, 1));
    void save(next);
  }
  const name = (tag: string) => <span className="website-language-name"><bdi>{describe(tag)}</bdi> <bdi dir="ltr">[{tag}]</bdi></span>;
  return <div className="website-languages">
    <h3>{t('workspace:websiteLanguages')}</h3>
    <p>{t('workspace:languageHelp')}</p>
    <SettingSwitch label={t('workspace:followInterface')} checked={followInterface} disabled={saving}
      onChange={() => void save(followInterface ? tags : [])} />
    <ol ref={list} aria-label={t('workspace:websiteLanguages')}>
      {tags.map((tag, index) => {
        function control(label: string, icon: 'chevron-right' | 'trash', click: () => void, disabled: boolean) {
          return <button type="button" aria-label={label + ' · ' + describe(tag) + ' [' + tag + ']'} title={label}
            disabled={saving || disabled} onClick={click}><Icon name={icon} size={17} /></button>;
        }
        return <li key={tag} data-target={target === index || undefined} data-moving={moving === index || undefined}>
          {tags.length > 1 && <span className="language-grip" aria-hidden="true"
            onPointerDown={e => {
              if (saving || e.button !== 0 || !e.isPrimary) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              setMoving(index); setTarget(index);
            }} onPointerMove={e => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              const rows = [...list.current!.children];
              const found = rows.findIndex(row => row.getBoundingClientRect().bottom >= e.clientY);
              setTarget(found < 0 ? rows.length - 1 : found);
            }} onPointerUp={() => { if (moving === index && target !== undefined) move(index, target); }}
            onLostPointerCapture={() => { setMoving(undefined); setTarget(undefined); }}>
            <svg width="16" height="20" viewBox="0 0 16 20" fill="currentColor">
              {[4, 10, 16].map(y => <g key={y}><circle cx="5" cy={y} r="1.45" /><circle cx="11" cy={y} r="1.45" /></g>)}
            </svg>
          </span>}
          {name(tag)}
          {tags.length > 1 && <div>
            {control(t('workspace:moveUp'), 'chevron-right', () => move(index, index - 1), index === 0)}
            {control(t('workspace:moveDown'), 'chevron-right', () => move(index, index + 1), index === tags.length - 1)}
            {control(t('workspace:removeLanguage'), 'trash', () => void save(tags.filter(value => value !== tag)), false)}
          </div>}
        </li>;
      })}
    </ol>
    {tags.length >= 32 ? <p>{t('workspace:languageLimit')}</p> : query === undefined ?
      <button className="language-add secondary" ref={add} type="button" disabled={saving} onClick={() => search('')}>
        <Icon name="plus" size={17} />{t('workspace:addLanguage')}
      </button> :
      <div className="language-chooser" onKeyDown={e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
      }}>
        <div>
          <input type="search" autoFocus autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
            aria-label={t('workspace:findLanguage')} placeholder={t('workspace:findLanguage')} value={query} dir="auto"
            onChange={event => search(event.currentTarget.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || !matches.length) return;
              if (e.key === 'ArrowDown') e.currentTarget.closest('.language-chooser')?.querySelector<HTMLButtonElement>('ul button')?.focus();
              if (e.key === 'Enter') { e.preventDefault(); void save([...tags, matches[0]!]); }
            }} />
          <button type="button" aria-label={t('common:cancel')} onClick={cancel}><Icon name="close" size={17} /></button>
        </div>
        <ul aria-label={t('workspace:addLanguage')} onKeyDown={event => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          const li = (event.target as Element).closest('li');
          const sibling = event.key === 'ArrowUp' ? li?.previousElementSibling : li?.nextElementSibling;
          if (sibling) sibling.querySelector('button')?.focus();
          else if (event.key === 'ArrowUp') event.currentTarget.parentElement?.querySelector('input')?.focus();
        }}>
          {matches.map(tag => <li key={tag}><button type="button" disabled={saving}
            onClick={() => void save([...tags, tag])}>{name(tag)}<Icon name="plus" size={17} /></button></li>)}
          {!matches.length && <li><p role="status">{t('workspace:noLanguage')}</p></li>}
        </ul>
      </div>}
  </div>;
}
