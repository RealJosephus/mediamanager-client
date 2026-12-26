import { useEffect, useRef, useState } from 'react';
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
export function useHomeCandidates({ group, load, types, selected, currentName, multiple, change }: HomeCandidateProps) {
  const [open, expand] = useState(false), [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0), [attempt, retry] = useState(0);
  const [page, setPage] = useState<SourceHomeCandidatePage>(), [failed, fail] = useState(false);
  const [pending, busy] = useState(false);
  const labels = useRef(new Map<string, string>());
  const scope = types?.join(',') ?? '';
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
          if (result.next !== null && (!Number.isSafeInteger(result.next) || result.next <= offset)) throw new Error('response');
          for (const entry of result.entries) labels.current.set(entry.value, entry.label);
          setPage(previous => {
            const values = new Map<string, Entry>();
            if (offset > 0) for (const entry of previous?.entries ?? []) values.set(entry.value, entry);
            for (const entry of result.entries) values.set(entry.value, entry);
            return { entries: [...values.values()], next: result.next };
          });
        }).catch(() => { if (active) fail(true); }).finally(() => { if (active) busy(false); });
    }, search && offset === 0 ? 240 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [scope, group, load, open, search, offset, attempt]);
  const names = selected.map(id => labels.current.get(id) || currentName);
  return { open, search, names, failed, pending, entries: page?.entries ?? [], more: page?.next != null,
    toggle() { expand(!open); setOffset(0); setPage(undefined); setSearch(''); },
    filter(text: string) { setSearch(text); setOffset(0); setPage(undefined); },
    next() { if (page?.next != null && !pending) setOffset(page.next); },
    retry() { retry(number => number + 1); },
    pick(entry: Entry) {
      if (!multiple) { change([entry.value], entry.label); expand(false); return; }
      change(selected.includes(entry.value) ? selected.filter(value => value !== entry.value) : [...selected, entry.value]);
    },
    remove(id: string) { change(selected.filter(value => value !== id)); },
  };
}
