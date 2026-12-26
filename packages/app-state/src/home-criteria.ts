import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import type { message } from '@mediamanager/i18n';
import type { SourceHomeBlock, SourceHomeCandidatePage, SourceHomeCandidateRequest, SourceHomeCriteriaOptions,
  SourceHomeEditor, SourceHomeLookup, SourceLibraryTab } from '@mediamanager/plugin-sdk';

export function changeSectionKind(block: SourceHomeBlock, value: SourceHomeBlock['value']): SourceHomeBlock {
  if (block.value === value) return block;
  return { ...block, value, parentId: undefined, parentTitle: undefined, criteria: undefined };
}

export function homeConditions(options: SourceHomeCriteriaOptions, t: typeof message) {
  return options.flags.map(key => ({
    key, label: t(key === 'played' ? 'catalog:state' : key === 'favorite' ? 'library:favorite' : 'catalog:progress'),
    choices: [{ value: '', label: t('catalog:any') },
      { value: 'true', label: t(key === 'played' ? 'catalog:played' : 'common:on') },
      { value: 'false', label: t(key === 'played' ? 'catalog:unplayed' : 'common:off') }],
  }));
}

export function homeSorts(options: SourceHomeCriteriaOptions, t: typeof message) {
  return [{ value: '' as const, label: t('home:default') }, ...options.sorts.map(value =>
    ({ value, label: t(value === 'random' ? 'library:shuffleBrowse' : `catalog:${value}` as const) }))];
}

export interface HomeCandidateProps {
  group: SourceHomeLookup;
  types?: readonly SourceLibraryTab[];
  selected: readonly string[];
  currentName?: string;
  multiple: boolean;
  label: string;
  load(input: SourceHomeCandidateRequest): Promise<SourceHomeCandidatePage>;
  change(ids: readonly string[], label?: string): void;
}

export function homeLookups(editor: SourceHomeEditor, block: SourceHomeBlock, load: HomeCandidateProps['load'],
  change: (next: SourceHomeBlock) => void, t: typeof message): HomeCandidateProps[] {
  const { value, criteria } = block;
  if (!editor.lookups) return [];
  if ((value === 'playlist' || value === 'collection') && editor.lookups.includes(value)) {
    return [{ group: value, load, label: t(`home:${value}`), multiple: false,
      selected: block.parentId ? [block.parentId] : [], currentName: block.parentTitle,
      change: ([parentId], parentTitle) => change({ ...block, parentId, parentTitle }) }];
  }
  if (value !== 'items') return [];
  return editor.lookups.flatMap(group => group === 'playlist' || group === 'collection' ? [] : [{
    group, load, types: criteria?.types, label: t(`catalog:${group}`), multiple: true, selected: criteria?.[group] ?? [],
    change: (ids: readonly string[]) => change({ ...block, criteria: { ...criteria, [group]: ids } }),
  }]);
}

type Entry = SourceHomeCandidatePage['entries'][number];

function checkPage(page: SourceHomeCandidatePage, offset: number) {
  if (page.next !== null && (!Number.isSafeInteger(page.next) || page.next <= offset)) throw new Error('response');
}

/** Some catalogs only expose paginated choices. Never substitute a search
 * match for a saved identity or allow a repeated page to keep polling. */
export async function savedHomeChoices(load: HomeCandidateProps['load'], input: Omit<SourceHomeCandidateRequest, 'offset'>,
  selected: readonly string[], signal: AbortSignal, receive: (matches: readonly Entry[]) => void) {
  const saved = [...new Set(selected)];
  for (let start = 0; start < saved.length; start += 32) {
    const batch = saved.slice(start, start + 32);
    const missing = new Set(batch), visited = new Set<string>();
    let offset = 0;
    while (missing.size && !signal.aborted) {
      const page = await load({ ...input, saved: batch, offset });
      if (signal.aborted) return;
      checkPage(page, offset);
      const count = visited.size;
      const found = page.entries.filter(({ value }) => {
        visited.add(value);
        return missing.delete(value);
      });
      if (found.length) receive(found);
      if (page.next === null || visited.size === count) break;
      offset = page.next;
    }
  }
}

export function useHomeCandidates({ group, load, types, selected, currentName, multiple, change }: HomeCandidateProps) {
  const [open, expand] = useState(false), [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0), [attempt, retry] = useState(0);
  const [page, setPage] = useState<SourceHomeCandidatePage>(), [failed, fail] = useState(false);
  const [pending, busy] = useState(false);
  const [known, setKnown] = useState<{ load: HomeCandidateProps['load']; group: SourceHomeLookup; labels: Map<string, string> }>();
  const labels = known?.load === load && known.group === group ? known.labels : undefined;
  const remember = useCallback((entries: readonly Entry[]) => {
    setKnown(before => {
      const map = new Map(before?.load === load && before.group === group ? before.labels : undefined);
      for (const entry of entries) map.set(entry.value, entry.label);
      return { load, group, labels: map };
    });
  }, [group, load]);
  const scope = types?.join(',') ?? '';
  const selection = JSON.stringify(currentName ? [] : selected);
  const unresolved = useEffectEvent(() => selected.filter(id => !labels?.has(id)));
  useEffect(() => {
    if (selection === '[]' || open) return;
    const missing = unresolved();
    if (!missing.length) return;
    const request = new AbortController();
    const timer = setTimeout(() => {
      void savedHomeChoices(load, { group, types: scope ? scope.split(',') as SourceLibraryTab[] : [] },
        missing, request.signal, remember).catch(() => {
          // A failed friendly-name lookup cannot drop a saved filter.
          // Opening the picker retries against the live account.
        });
    }, 0);
    return () => { request.abort(); clearTimeout(timer); };
  }, [group, load, scope, selection, remember, open]);
  useEffect(() => {
    setPage(undefined); setOffset(0); fail(false);
  }, [scope, group, load]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    busy(true); fail(false);
    const timer = setTimeout(() => {
      void load({ group, offset, search: search.trim(), types: scope ? scope.split(',') as SourceLibraryTab[] : [] })
        .then(result => {
          if (!active) return;
          checkPage(result, offset);
          remember(result.entries);
          setPage(previous => {
            const values = new Map<string, Entry>();
            if (offset > 0) for (const entry of previous?.entries ?? []) values.set(entry.value, entry);
            for (const entry of result.entries) values.set(entry.value, entry);
            return { entries: [...values.values()], next: result.next };
          });
        }).catch(() => { if (active) fail(true); }).finally(() => { if (active) busy(false); });
    }, search && offset === 0 ? 240 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [scope, group, load, open, search, offset, attempt, remember]);
  const names = selected.map(id => labels?.get(id) || currentName);
  return { open, search, names, failed, pending, entries: page?.entries ?? [], more: page?.next != null,
    // Mark the request pending in the same commit as the user's action.
    // Otherwise the TV picker can focus the footer before the load effect runs.
    toggle() { busy(!open); fail(false); expand(!open); setOffset(0); setPage(undefined); setSearch(''); },
    filter(text: string) {
      if (text === search && offset === 0) return;
      busy(true); fail(false); setSearch(text); setOffset(0); setPage(undefined);
    },
    next() {
      if (page?.next == null || pending) return;
      busy(true); setOffset(page.next);
    },
    retry() { busy(true); fail(false); retry(number => number + 1); },
    pick(entry: Entry) {
      if (!multiple) { change([entry.value], entry.label); expand(false); return; }
      change(selected.includes(entry.value) ? selected.filter(value => value !== entry.value) : [...selected, entry.value]);
    },
    remove(id: string) { change(selected.filter(value => value !== id)); },
  };
}
