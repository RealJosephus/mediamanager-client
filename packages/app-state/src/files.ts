import type { ConnectionSlot } from '@mediamanager/host-core';
import type { useAppliedLocales } from '@mediamanager/i18n/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { createLibraryHub, LibraryMovie } from './library.ts';
import type { DirectoryTarget, MediaDirectory } from './media-directory.ts';

type Client = Pick<ReturnType<typeof createLibraryHub>, 'browseFiles' | 'openFileVideo' | 'closeFiles'>;
type Formats = Pick<ReturnType<typeof useAppliedLocales>, 'collator' | 'formatDate' | 'formatTime' | 'formatLocale'>;
type Entry = MediaDirectory['entries'][number];
type Bookmark = { search: string; selected?: string };
const priority = { directory: 0, video: 1, file: 2 };
const normalize = (value: string) => value.normalize('NFC').toLowerCase();
const identity = (slot: ConnectionSlot) => JSON.stringify([slot.slotId, slot.pluginId, slot.serverId, slot.userId]);

export function directoryRows(directory: MediaDirectory, search: string, collator: Intl.Collator) {
  const term = normalize(search.trim());
  return directory.entries.flatMap((entry, index) => {
    const matches = entry.companions ? Object.values(entry.companions).flat() : [];
    if (term && ![entry.name, ...matches].some(name => normalize(name).includes(term))) return [];
    return [{ entry, index, matches }];
  }).sort((a, b) => priority[a.entry.kind] - priority[b.entry.kind] || collator.compare(a.entry.name, b.entry.name));
}

function description(entry: Entry, formats: Formats) {
  const parts: string[] = [];
  if (entry.kind !== 'directory' && entry.size !== undefined) {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    let value = entry.size, i = 0;
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
    parts.push(new Intl.NumberFormat(formats.formatLocale, { maximumFractionDigits: 2 }).format(value) + ' ' + units[i]);
  }
  const stamp = entry.modifiedAt && Date.parse(entry.modifiedAt);
  if (typeof stamp === 'number' && Number.isFinite(stamp)) parts.push(formats.formatDate(stamp) + ' ' + formats.formatTime(stamp));
  return parts.join(' · ');
}

/** Navigation owns only names, row numbers and a single opaque listing grant.
 * Returning to a folder always obtains fresh entries, even after a failed open. */
export function useMediaDirectory(client: Client | undefined, slots: ConnectionSlot[], formats: Formats, open: (item: LibraryMovie) => void) {
  const [chosen, choose] = useState<string>();
  const slot = chosen ? slots.find(item => identity(item) === chosen) : undefined;
  const id = slot?.slotId;
  const [directory, show] = useState<MediaDirectory>();
  const [draft, setDraft] = useState('');
  const [bookmark, remember] = useState<Bookmark>({ search: '' });
  const stack = useRef<Bookmark[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState<'library:forbidden' | 'library:expired' | 'library:requestError' | 'library:folderChanged'>();
  const sequence = useRef(0);
  const selected = useRef<string>(undefined);
  const rows = useMemo(() => directory ? directoryRows(directory, bookmark.search, formats.collator) : [],
    [directory, bookmark.search, formats.collator]);

  function perform<T>(work: () => Promise<T>, apply: (result: T) => void) {
    const ticket = ++sequence.current;
    setBusy(true); fail(undefined);
    void work().then(result => {
      if (ticket === sequence.current) apply(result);
    }).catch(reason => {
      if (ticket !== sequence.current) return;
      const code = reason instanceof Error ? reason.message : undefined;
      fail(code === 'forbidden' ? 'library:forbidden' : code === 'unauthorized' ? 'library:expired' :
        code === 'configuration-changed' ? 'library:folderChanged' : 'library:requestError');
    }).finally(() => { if (ticket === sequence.current) setBusy(false); });
  }

  function search(search: string, name?: string) {
    selected.current = name;
    setDraft(search);
    remember({ search, selected: name });
  }
  function read(target?: DirectoryTarget, from?: string) {
    if (!client || !id) return;
    perform(() => client.browseFiles(id, target), page => {
      if (!target) { stack.current = []; search(''); }
      else if ('directory' in target) {
        stack.current.push({ ...bookmark, selected: from });
        search('');
      } else {
        const previous = stack.current[target.ancestor] ?? { ...bookmark, selected: selected.current };
        stack.current.length = target.ancestor;
        search(previous.search, previous.selected);
      }
      show(page);
    });
  }
  function close() {
    sequence.current++;
    if (!chosen) return;
    choose(undefined);
    stack.current = [];
    show(undefined); search(''); fail(undefined); setBusy(false);
  }
  function select(next?: string) {
    const item = slots.find(row => row.slotId === next) ?? slots[0];
    if (!item) return;
    if (chosen === identity(item)) return read();
    close();
    choose(identity(item));
  }
  useEffect(() => {
    if (!client || !id) { if (chosen) close(); return; }
    read();
    return () => { sequence.current++; void client.closeFiles(id).catch(() => undefined); };
  }, [client, id, chosen]);

  const level = (directory?.trail.length ?? 1) - 1;
  function jump(ancestor: number) {
    if (!directory || !ancestor && error) read();
    else read({ revision: directory.revision, ancestor });
  }
  function visit(index: number) {
    const entry = directory?.entries[index];
    if (!entry || !directory || !client || !id || busy || entry.kind === 'file') return;
    selected.current = entry.name;
    const revision = directory.revision;
    if (entry.kind === 'directory') read({ revision, directory: index }, entry.name);
    else perform(() => client.openFileVideo(id, revision, index), result => {
      remember({ ...bookmark, selected: entry.name });
      open(result);
    });
  }
  const position = useMemo(() => bookmark.selected ? rows.findIndex(row => row.entry.name === bookmark.selected) : -1,
    [rows, bookmark.selected]);
  return { slot, slots, select, close, directory, rows, visit, jump, busy, error, draft, setDraft, search, query: bookmark.search,
    describe: (entry: Entry) => description(entry, formats),
    returning: position >= 0, position: Math.max(0, position),
    refresh: () => directory ? read({ revision: directory.revision, ancestor: level }) : read(),
    back: () => level ? read({ revision: directory!.revision, ancestor: level - 1 }) : close(),
    nested: level > 0, locale: formats.formatLocale };
}
export type FileNavigation = ReturnType<typeof useMediaDirectory>;
