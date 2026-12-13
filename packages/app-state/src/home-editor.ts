import type { SourceHomeBlock, SourceHomeEdit, SourceHomeEditor, SourcePresentationPatch, SourceLibraryView } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState } from 'react';
import type { AccountHome, HomeClient, LibraryHome } from './home.ts';

export function moved<T>(items: readonly T[], index: number, to: number) {
  const values = [...items];
  if (index >= 0 && index < values.length && to >= 0 && to < values.length) values.splice(to, 0, ...values.splice(index, 1));
  return values;
}

export function fixedReorder(blocks: readonly SourceHomeBlock[], index: number, to: number) {
  // A default means the default of that position. Materialize it when it moves to another position.
  return moved(blocks, index, to).map((block, i) => {
    const target = blocks[i]!;
    return { ...target, value: block.id !== target.id && block.value === 'default' ? block.defaultValue ?? 'none' : block.value };
  });
}

export function viewChanges(initial: readonly SourceLibraryView[], views: readonly SourceLibraryView[]): SourcePresentationPatch {
  const patch: SourcePresentationPatch = {};
  if (views.some((view, i) => view.id !== initial[i]?.id)) patch.orderedViews = views.map(v => v.id);
  const old = new Map(initial.map(v => [v.id, v]));
  const landing: Record<string, SourceLibraryView['defaultLandingTab']> = {};
  for (const view of views) {
    if (view.defaultLandingTab !== old.get(view.id)?.defaultLandingTab) landing[view.id] = view.defaultLandingTab;
  }
  if (Object.keys(landing).length) patch.landing = landing;
  if (views.some(v => v.hidden !== old.get(v.id)?.hidden)) patch.hiddenViews = views.filter(v => v.canHide && v.hidden).map(v => v.id);
  if (views.some(v => v.grouped !== old.get(v.id)?.grouped)) patch.groupedViews = views.filter(v => v.canGroup && v.grouped).map(v => v.id);
  if (views.some(v => v.excludeFromHome !== old.get(v.id)?.excludeFromHome)) patch.excludedViews = views.filter(v => v.excludeFromHome).map(v => v.id);
  return patch;
}

export function useHomeEditor(client: HomeClient, home: LibraryHome, account: AccountHome) {
  const { slot: { slotId }, model } = account;
  const [editor, setEditor] = useState<SourceHomeEditor>();
  const [error, setError] = useState<string>(), [saved, setSaved] = useState(false), [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const serial = useRef(0);
  useEffect(() => {
    const id = ++serial.current;
    setEditor(undefined); setError(undefined);
    void client.homeEditor(slotId, model.revision).then(result => {
      if (id === serial.current && result.revision === model.revision) setEditor(result);
    }, reason => { if (id === serial.current) setError(reason instanceof Error ? reason.message : 'unavailable'); });
    return () => { ++serial.current; };
  }, [client, model, slotId, attempt]);
  async function save(change: SourceHomeEdit | SourcePresentationPatch) {
    if (saving || editor?.revision !== model.revision) return false;
    const id = serial.current;
    setSaving(true); setError(undefined); setSaved(false);
    try {
      const result = 'action' in change ? await client.editHome(slotId, model.revision, change)
        : await client.updatePresentation(slotId, model.revision, change);
      if (id !== serial.current) return false;
      home.replace(slotId, result);
      setSaved(true);
      return true;
    } catch (reason) {
      if (id === serial.current) setError(reason instanceof Error ? reason.message : 'unavailable');
      return false;
    } finally { setSaving(false); }
  }
  return { editor: editor?.revision === model.revision ? editor : undefined, error, saving, saved, save,
    dirty() { setSaved(false); }, retry() { setAttempt(i => i + 1); } };
}

export const displayToggles = ['autoplayNext', 'hidePlayedInLatest', 'useEpisodeImages', 'hideSpoilers', 'logoAsTitle', 'enableFocusPreviews',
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
