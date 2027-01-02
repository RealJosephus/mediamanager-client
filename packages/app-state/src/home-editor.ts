import type { SourceDisplaySettings, SourceHomeBlock, SourceHomeCandidateRequest, SourceHomeEdit, SourceHomeEditor, SourcePresentationAccess, SourcePresentationPatch, SourceLibraryView } from '@mediamanager/plugin-sdk';
import { accountTrackSettings, mediaLanguageEndonym, mediaLanguageName, type TrackPreferences } from '@mediamanager/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountHome, HomeClient, LibraryHome } from './home.ts';
import { moved } from './reorder.ts';
export { moved } from './reorder.ts';
export { homeConditions, homeLookups, homeSorts, changeSectionKind, useHomeCandidates, type HomeCandidateProps } from './home-criteria.ts';

// A single preference sync must never send a partial language or mode update.
export function trackSettingsForAccount(model: SourcePresentationAccess, preferences: TrackPreferences) {
  const settings = accountTrackSettings(preferences);
  return model.readOnlySettings?.some(name => Object.hasOwn(settings, name)) ? undefined : settings;
}

export function fixedChoices(row: SourceHomeBlock, choices: SourceHomeEditor['choices']): SourceHomeBlock['value'][] {
  const omit = row.implicitDefault && choices.includes('default') && row.value !== row.defaultValue;
  return [...row.value === 'unknown' ? ['unknown' as const] : [], ...choices.filter(value => !omit || value !== row.defaultValue)];
}

export function canMoveFixed(blocks: readonly SourceHomeBlock[], index: number, to: number) {
  const first = Math.min(index, to), last = Math.max(index, to);
  return Number.isInteger(first) && Number.isInteger(last) && first >= 0 && last < blocks.length
    && blocks.slice(first, last + 1).every(row => row.value !== 'unknown');
}

export function fixedReorder(blocks: readonly SourceHomeBlock[], index: number, to: number, original = blocks) {
  if (!canMoveFixed(blocks, index, to)) return [...blocks];
  // A default means the default of that position. Materialize it when it moves to another position.
  return moved(blocks, index, to).map((block, i) => {
    const target = blocks[i]!, initial = original[i];
    if (block.id === target.id) return target;
    const value = block.value === 'default' ? block.defaultValue ?? 'none' : block.value;
    const reset = (initial?.value === 'default' || target.implicitDefault) && (target.defaultValue ?? 'none') === value;
    return { ...target, value: reset ? 'default' as const : value };
  });
}

export function viewChanges(initial: readonly SourceLibraryView[], views: readonly SourceLibraryView[],
  initialGroups: SourceHomeEditor['groupingOptions'] = [], groups = initialGroups): SourcePresentationPatch {
  const patch: SourcePresentationPatch = {};
  if (views.some((view, i) => view.id !== initial[i]?.id)) patch.orderedViews = views.map(v => v.id);
  const old = new Map(initial.map(v => [v.id, v]));
  const landing: Record<string, SourceLibraryView['defaultLandingTab']> = {};
  for (const view of views) {
    if (view.defaultLandingTab !== old.get(view.id)?.defaultLandingTab) landing[view.id] = view.defaultLandingTab;
  }
  if (Object.keys(landing).length) patch.landing = landing;
  if (views.some(v => !!v.hidden !== !!old.get(v.id)?.hidden)) patch.hiddenViews = views.filter(v => v.canHide && v.hidden).map(v => v.id);
  if (groups.some((group, i) => group.grouped !== initialGroups[i]?.grouped)) {
    patch.groupedViews = groups.filter(group => group.grouped).map(group => group.id);
  }
  if (views.some(v => v.excludeFromHome !== old.get(v.id)?.excludeFromHome)) patch.excludedViews = views.filter(v => v.excludeFromHome).map(v => v.id);
  return patch;
}

export function useHomeEditor(client: HomeClient, home: LibraryHome, account: AccountHome, panel: HomeSettingsPanel | 'language') {
  const { slot: { slotId }, model } = account;
  const [editor, setEditor] = useState<SourceHomeEditor>();
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string>(), [saving, setSaving] = useState(false);
  const [result, setResult] = useState<'saved' | 'failed'>();
  const [attempt, setAttempt] = useState(0);
  const serial = useRef(0);
  useEffect(() => {
    const id = ++serial.current;
    setEditor(undefined); setError(undefined); setDirty(false);
    setResult(previous => previous === 'saved' ? previous : undefined);
    void client.homeEditor(slotId, model.revision).then(result => {
      if (id === serial.current && result.revision === model.revision) setEditor(result);
    }, reason => { if (id === serial.current) setError(reason instanceof Error ? reason.message : 'unavailable'); });
    return () => { ++serial.current; };
  }, [client, model.revision, slotId, attempt]);
  async function save(change: SourceHomeEdit | SourcePresentationPatch) {
    if (saving || editor?.revision !== model.revision) return false;
    const id = serial.current;
    setSaving(true); setError(undefined); setResult(undefined);
    try {
      const result = 'action' in change ? await client.editHome(slotId, model.revision, change)
        : await client.updatePresentation(slotId, model.revision, change);
      if (id !== serial.current) return false;
      home.replace(slotId, result);
      setDirty(false); setResult('saved');
      return true;
    } catch (reason) {
      if (id !== serial.current) return false;
      const code = reason instanceof Error ? reason.message : 'unavailable';
      // Only a draft can be resubmitted in place. Never replay a move, creation or deletion.
      if ((!('action' in change) || change.action === 'replace') && !['configuration-changed', 'unauthorized', 'forbidden'].includes(code)) {
        setResult('failed');
      } else setError(code);
      return false;
    } finally { setSaving(false); }
  }
  function changed(value: boolean) { setDirty(value); setResult(undefined); }
  function leave(action: () => void, confirm: (discard: () => void) => void) {
    if (saving) return;
    const proceed = () => { changed(false); action(); };
    if (dirty) confirm(proceed);
    else proceed();
  }
  const message = error === 'configuration-changed' ? 'home:changed' : error === 'unauthorized' ? 'library:expired'
    : error === 'forbidden' ? 'catalog:noPermission' : error ? 'library:requestError' : undefined;
  const showSave = panel === 'display' || panel === 'libraries' || (panel === 'sections' && model.home.format === 'fixed');
  const canSubmit = showSave && dirty && error !== 'configuration-changed' && !(panel === 'sections' && editor?.readOnly);
  const candidates = useCallback((input: SourceHomeCandidateRequest) =>
    client.homeCandidates(slotId, model.revision, input), [client, slotId, model.revision]);
  return { editor: editor?.revision === model.revision ? editor : undefined, error: message, saving, saved: result === 'saved',
    saveFailed: result === 'failed', showSave, canSubmit, save, changed, leave, candidates,
    refresh: error === 'configuration-changed' ? home.refresh : () => setAttempt(i => i + 1),
  } as const;
}

export function displayChanges(initial: SourceDisplaySettings, values: Partial<SourceDisplaySettings>) {
  const patch = { ...values };
  for (const key of Object.keys(patch) as (keyof SourceDisplaySettings)[]) {
    const before = initial[key], after = patch[key];
    if (after === before || Array.isArray(after) && Array.isArray(before) && after.length === before.length &&
        after.every((value, index) => value === before[index])) delete patch[key];
  }
  return patch;
}

export type HomeSettingsPanel = 'sections' | 'libraries' | 'display';

export function languageRanking(values: SourceDisplaySettings, name: 'audioLanguage' | 'subtitleLanguage') {
  const field = name === 'audioLanguage' ? 'audioLanguageFallbacks' : 'subtitleLanguageFallbacks';
  const primary = values[name], fallback = values[field];
  if (primary === undefined || !fallback) return;
  const selected = primary ? [primary, ...fallback] : [];
  function choose(next: readonly string[]): Partial<SourceDisplaySettings> {
    return { [name]: next[0] ?? '', [field]: next.slice(1) };
  }
  return { selected, choose, move: (from: number, to: number) => choose(moved(selected, from, to)) };
}

export function useLanguageMenus(source: SourceHomeEditor['trackLanguages'], anyLanguage: string) {
  return useMemo(() => {
    function menu(key: 'audioLanguage' | 'subtitleLanguage') {
      const options = source?.[key];
      if (!options) return;
      const choices = [{ value: '', label: anyLanguage }, ...options];
      const keywords = new Map(options.map(row => [row.value, [row.value, row.keywords, mediaLanguageEndonym(row.value),
        mediaLanguageName(row.value), mediaLanguageName(row.value, 'en')].filter(Boolean).join(' ')]));
      return { choices, keywords, options, labels: new Map(options.map(row => [row.value, row.label])) };
    }
    return { audioLanguage: menu('audioLanguage'), subtitleLanguage: menu('subtitleLanguage') };
  }, [source, anyLanguage]);
}

/** Both settings entry points edit the same live device preferences, outside the server draft. */
export function deviceDisplayOptions({ hero, sourceBadges, videoPrefs }: LibraryHome, hover = false) {
  return [
    { label: 'home:hero', setting: hero },
    { label: hover ? 'home:sourceBadges' : 'home:focusedSourceBadges', setting: sourceBadges },
    { label: 'library:poster', setting: videoPrefs.poster },
    { label: 'library:showFinish', setting: videoPrefs.showFinish },
    { label: 'library:showMedia', setting: videoPrefs.showMedia },
    { label: 'home:spoilerBlur', setting: videoPrefs.spoilerBlur },
    { label: 'library:cinema', setting: videoPrefs.cinema },
  ] as const;
}

function blockValues(row: SourceHomeBlock) {
  return JSON.stringify([row.value, row.title ?? '', row.parentId ?? '', row.viewType ?? 'poster-cards',
    row.imagePreference ?? 'auto', row.direction ?? 'auto', row.display ?? 'always',
    [...row.excludedLibraries ?? []].sort(), row.includeNextUp ?? true,
    [...row.criteria?.types ?? []].sort(), [...row.criteria?.libraries ?? []].sort(), row.criteria?.sort,
    !!row.criteria?.descending, row.criteria?.played, row.criteria?.favorite, row.criteria?.resumable,
    [...row.criteria?.genres ?? []].sort(), [...row.criteria?.tags ?? []].sort(), [...row.criteria?.studios ?? []].sort()]);
}

/** One draft per mounted panel. The same patch drives Save and the discard prompt. */
export function useHomeDraft(panel: HomeSettingsPanel, editor: SourceHomeEditor, account: AccountHome, controller: ReturnType<typeof useHomeEditor>) {
  const fixed = account.model.home.format === 'fixed';
  const [blocks, replace] = useState(editor.blocks), [block, configure] = useState<SourceHomeBlock>();
  const [views, update] = useState(editor.views), [settings, patch] = useState<Partial<SourceDisplaySettings>>({});
  const [groups, setGroups] = useState(editor.groupingOptions ?? []);
  const [days, setDays] = useState(() => account.model.settings.maxDaysForNextUp?.toString());
  const invalidDays = (value: string | undefined) => value !== undefined && (!/^\d+$/.test(value) || Number(value) > 1000);
  const canSubmit = controller.canSubmit && !invalidDays(days);
  const { changed, save } = controller;
  function display(next: Partial<SourceDisplaySettings>, input = days) {
    const diff = displayChanges(account.model.settings, { ...settings, ...next });
    patch(diff); changed(invalidDays(input) || Object.keys(diff).length > 0);
  }
  const nextUpDays = days === undefined ? undefined : {
    value: days, invalid: invalidDays(days),
    change(value: string) {
      setDays(value);
      display(invalidDays(value) ? {} : { maxDaysForNextUp: Number(value) }, value);
    },
  };
  function changeViews(next: readonly SourceLibraryView[]) {
    update(next); changed(Object.keys(viewChanges(editor.views, next, editor.groupingOptions, groups)).length > 0);
  }
  function changeGroup(id: string, grouped: boolean) {
    const next = groups.map(group => group.id === id ? { ...group, grouped } : group);
    setGroups(next); changed(Object.keys(viewChanges(editor.views, views, editor.groupingOptions, next)).length > 0);
  }
  function changeBlocks(next: readonly SourceHomeBlock[]) {
    replace(next); changed(next.some((row, i) => row.value !== editor.blocks[i]?.value));
  }
  function reorder(from: number, to: number) {
    if (panel === 'libraries') changeViews(moved(views, from, to));
    else if (fixed) changeBlocks(fixedReorder(blocks, from, to, editor.blocks));
    else void save({ action: 'move', id: blocks[from]!.id, index: to });
  }
  function submit() {
    if (!canSubmit) return;
    void save(panel === 'sections' ? { action: 'replace', values: blocks.map(row => row.value) }
      : panel === 'display' ? { settings } : viewChanges(editor.views, views, editor.groupingOptions, groups));
  }
  return { fixed, blocks, block, views, groups, changeGroup, values: { ...account.model.settings, ...settings }, display, nextUpDays, canSubmit, configure, reorder, submit,
    canMoveSection(index: number, to: number) { return !fixed || canMoveFixed(blocks, index, to); },
    changeView(next: SourceLibraryView) { changeViews(views.map(view => view.id === next.id ? next : view)); },
    chooseSection(id: string, value: SourceHomeBlock['value']) {
      changeBlocks(blocks.map(row => row.id === id ? { ...row, value } : row));
    },
    editBlock(next: SourceHomeBlock) {
      const initial = editor.blocks.find(row => row.id === next.id) ?? { id: '', value: 'libraries' as const };
      configure(next); changed(blockValues(next) !== blockValues(initial));
    },
    cancelBlock() { configure(undefined); changed(false); },
  };
}

export const displayToggles = ['autoplayNext', 'hidePlayedInLatest', 'useEpisodeImages', 'hideSpoilers', 'logoAsTitle', 'enableFocusPreviews',
  'showMissingEpisodes', 'showSpecialsWithinSeasons',
  'showSubtitlesOnSkipBack', 'playDefaultAudio', 'rememberAudio', 'rememberSubtitles', 'showGuideChannelNumber'] as const;
export const segmentFields = ['introSkip', 'outroSkip', 'recapSkip', 'previewSkip', 'commercialSkip'] as const;
export const segmentActions = ['never', 'ask', 'automatic'] as const;
export const displayMenus = {
  seriesDisplay: ['episodes', 'single-season', 'seasons'], guideChannelStyle: ['image', 'name', 'both'],
  guideOrder: ['default', 'number', 'recent', 'name', 'favorites', 'favorite-number', 'favorite-name'],
  subtitleMode: ['Default', 'Always', 'OnlyForced', 'None', 'Smart'],
} as const;
export const durationFields = ['skipBackSeconds', 'skipForwardSeconds', 'resumeRewindSeconds'] as const;
export function durationOptions(name: typeof durationFields[number], current: number) {
  return [...new Set([...(name === 'resumeRewindSeconds' ? [0, 5, 10, 15, 20] : [5, 10, 15, 20, 30, 45, 60, 90, 120]), current])].sort((a, b) => a - b);
}
