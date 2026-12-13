import type { ConnectionSlot } from '@mediamanager/host-core';
import type { ScopedStorage } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState } from 'react';

export interface SearchGroup { id: string; name: string; members: string[] }
export interface SearchGroupStore {
  searchGroups(): Promise<SearchGroup[]>;
  saveSearchGroup(group: SearchGroup): Promise<void>;
  removeSearchGroup(id: string): Promise<void>;
}
export const localSearchId = 'local-files';
export function searchGroupStore(openStorage: () => ScopedStorage, slots: () => readonly ConnectionSlot[]): SearchGroupStore {
  const validId = (id: string) => /^group-[a-zA-Z0-9-]{1,96}$/.test(id);
  return {
    async searchGroups() {
      const storage = openStorage();
      const keys = (await storage.listKeys()).filter(validId).sort();
      const stored = await Promise.all(keys.map(id => storage.get(id)));
      return stored.flatMap(raw => raw ? [JSON.parse(raw) as SearchGroup] : []);
    },
    async saveSearchGroup({ id, name, members }) {
      const available = new Set(slots().filter(s => s.enabled && s.playable && !s.isApiKeyAdmin && s.capabilities.includes('search')).map(s => s.slotId));
      available.add(localSearchId);
      if (!validId(id) || !name.trim() || name.trim().length > 100 || !members.length || !members.every(key => available.has(key)))
        throw Error('invalid-group');
      await openStorage().set(id, JSON.stringify({ id, name: name.trim(), members: [...new Set(members)] }));
    },
    async removeSearchGroup(id) {
      if (!validId(id)) throw Error('invalid-group');
      await openStorage().delete(id);
    },
  };
}

export function searchSources(available: readonly string[], groups: readonly SearchGroup[], checked: readonly string[], overrides: Readonly<Record<string, boolean>>) {
  const union = new Set(groups.filter(group => checked.includes(group.id)).flatMap(group => group.members));
  return available.filter(id => overrides[id] ?? union.has(id));
}

export function useSearchScope(store: SearchGroupStore, slots: readonly ConnectionSlot[], local: boolean, enabled: boolean) {
  const [custom, setCustom] = useState<SearchGroup[]>([]), [failed, fail] = useState(false);
  const [checked, check] = useState(['libraries', 'online', 'local']);
  const [overrides, override] = useState<Record<string, boolean>>({});
  const revision = useRef(0);
  async function load() {
    const serial = ++revision.current;
    try { const result = await store.searchGroups(); if (serial === revision.current) { setCustom(result); fail(false); } }
    catch { if (serial === revision.current) fail(true); }
  }
  useEffect(() => {
    if (enabled) void load();
    return () => { revision.current++; };
  }, [store, enabled]);
  const searchable = slots.filter(s => s.enabled && s.playable && !s.isApiKeyAdmin && s.capabilities.includes('search'));
  const isLibraryServer = (slot: ConnectionSlot) => Boolean(slot.address) || slot.capabilities.includes('userState');
  const libraries = searchable.filter(isLibraryServer).map(s => s.slotId);
  const online = searchable.filter(s => !isLibraryServer(s)).map(s => s.slotId);
  const available = [...searchable.map(s => s.slotId), ...(local ? [localSearchId] : [])];
  const groups = [{ id: 'libraries', name: '', members: libraries }, { id: 'online', name: '', members: online },
    ...custom.map(group => ({ ...group, members: group.members.filter(id => available.includes(id)) })),
    { id: 'local', name: '', members: local ? [localSearchId] : [] }].filter(group => group.members.length);
  const selected = searchSources(available, groups, checked, overrides);
  const toggle = (id: string) => check(current => current.includes(id) ? current.filter(i => i !== id) : [...current, id]);
  const toggleSource = (id: string) => override(current => ({ ...current, [id]: !selected.includes(id) }));
  async function save(group: SearchGroup) {
    await store.saveSearchGroup(group);
    await load();
  }
  async function remove(id: string) {
    await store.removeSearchGroup(id);
    check(current => current.filter(value => value !== id));
    await load();
  }
  return { groups, custom, searchable, selected, checked, overrides, toggle, toggleSource, save, remove, failed, reload: load,
    resetOverrides: () => override({}) };
}
