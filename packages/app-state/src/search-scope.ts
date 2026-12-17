import type { ConnectionSlot, RegisteredPluginStatus } from '@mediamanager/host-core';
import type { ScopedStorage } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState } from 'react';

export interface SearchGroup { id: string; name: string; members: string[] }
export interface SearchGroupStore {
  searchGroups(): Promise<SearchGroup[]>;
  saveSearchGroup(group: SearchGroup): Promise<void>;
  removeSearchGroup(id: string): Promise<void>;
}
export const localSearchId = 'local-files';
export const workspaceSearchId = (id: string) => 'workspace:' + id;
const isWorkspaceKey = (key: string) => /^workspace:[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(key);
const listeners = new WeakMap<SearchGroupStore, Set<() => Promise<void>>>();

function storedGroup(raw: string, key: string): SearchGroup {
  const group: unknown = JSON.parse(raw);
  if (!group || typeof group !== 'object' || !('id' in group) || group.id !== key ||
      !('name' in group) || typeof group.name !== 'string' || !group.name.trim() || group.name.length > 100 ||
      !('members' in group) || !Array.isArray(group.members) || !group.members.length ||
      !group.members.every(id => typeof id === 'string' && id.length > 0)) throw Error('invalid-group');
  return { id: key, name: group.name, members: [...new Set<string>(group.members)] };
}

export function searchGroupStore(openStorage: () => ScopedStorage, slots: () => readonly ConnectionSlot[]): SearchGroupStore {
  const validId = (id: string) => /^group-[a-zA-Z0-9-]{1,96}$/.test(id);
  return {
    async searchGroups() {
      const storage = openStorage();
      const keys = (await storage.listKeys()).filter(validId).sort();
      const stored = await Promise.all(keys.map(id => storage.get(id)));
      return stored.flatMap((raw, index) => raw === null ? [] : [storedGroup(raw, keys[index]!)]);
    },
    async saveSearchGroup({ id, name, members }) {
      const available = new Set(slots().filter(s => s.enabled && s.playable && !s.isApiKeyAdmin && s.capabilities.includes('search')).map(s => s.slotId));
      available.add(localSearchId);
      // Workspace keys are preferences only. The renderer intersects them with its live, eligible registry.
      if (!validId(id) || !name.trim() || name.trim().length > 100 || !members.length ||
          !members.every(key => available.has(key) || isWorkspaceKey(key)))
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
  return available.filter(id => Object.hasOwn(overrides, id) ? overrides[id] : union.has(id));
}

export type SearchScopeSelection = { checked: string[]; overrides: Record<string, boolean> };

export function useSearchScope(store: SearchGroupStore, slots: readonly ConnectionSlot[], local: boolean, enabled: boolean,
  workspaces: readonly RegisteredPluginStatus[] = [], restore?: SearchScopeSelection) {
  const [custom, setCustom] = useState<SearchGroup[]>([]), [failed, fail] = useState(false);
  const [checked, check] = useState(restore?.checked ?? ['libraries', 'online', 'local']);
  const [overrides, override] = useState<Record<string, boolean>>(restore?.overrides ?? {});
  const revision = useRef(0);
  async function load() {
    const serial = ++revision.current;
    try { const result = await store.searchGroups(); if (serial === revision.current) { setCustom(Array.isArray(result) ? result : []); fail(false); } }
    catch { if (serial === revision.current) fail(true); }
  }
  useEffect(() => {
    if (!enabled) return;
    const active = listeners.get(store) ?? new Set<() => Promise<void>>();
    listeners.set(store, active);
    active.add(load);
    void load();
    return () => { revision.current++; active.delete(load); };
  }, [store, enabled]);
  const searchable = slots.filter(s => s.enabled && s.playable && !s.isApiKeyAdmin && s.capabilities.includes('search'));
  const sites = workspaces.filter(item => item.slot === 'workspace' && item.enabled && item.eligible && item.manifest.mediaLinks?.length);
  const siteKeys = sites.map(item => workspaceSearchId(item.id));
  const libraries = searchable.filter(s => !s.capabilities.includes('onlineVideo')).map(s => s.slotId);
  const online = [...searchable.filter(s => s.capabilities.includes('onlineVideo')).map(s => s.slotId), ...siteKeys];
  const available = [...searchable.map(s => s.slotId), ...siteKeys, ...(local ? [localSearchId] : [])];
  const groups = [{ id: 'libraries', name: '', members: libraries }, { id: 'online', name: '', members: online },
    ...custom.map(group => ({ ...group, members: group.members.filter(id => available.includes(id)) })),
    { id: 'local', name: '', members: local ? [localSearchId] : [] }].filter(group => group.members.length);
  const selected = searchSources(available, groups, checked, overrides);
  function toggle(id: string) {
    const group = groups.find(item => item.id === id);
    if (!group) return;
    // A direct group choice supersedes individual edits within that group only.
    override(current => Object.fromEntries(Object.entries(current).filter(([key]) => !group.members.includes(key))));
    if (checked.includes(id) && group.members.some(key => !selected.includes(key))) return;
    check(current => current.includes(id) ? current.filter(i => i !== id) : [...current, id]);
  }
  const toggleSource = (id: string) => override(current => ({ ...current, [id]: !selected.includes(id) }));
  const grouped = searchSources(available, groups, checked, {});
  function applySources(ids: readonly string[]) {
    // Keep following groups for every source without an explicit difference.
    if (available.every(id => ids.includes(id)) && grouped.length !== available.length) {
      check(groups.map(group => group.id));
      override({});
      return;
    }
    override(Object.fromEntries(available.filter(id => ids.includes(id) !== grouped.includes(id))
      .map(id => [id, ids.includes(id)])));
  }
  async function notify() {
    await Promise.all(Array.from(listeners.get(store) ?? [], refresh => refresh()));
  }
  async function save(group: SearchGroup) {
    await store.saveSearchGroup(group);
    await notify();
  }
  async function remove(id: string) {
    await store.removeSearchGroup(id);
    check(current => current.filter(value => value !== id));
    await notify();
  }
  return { groups, custom, searchable, sites, selected, checked, overrides, toggle, toggleSource, grouped, applySources, save, remove, failed, reload: load,
    selectAll: () => applySources(available), resetOverrides: () => override({}) };
}
