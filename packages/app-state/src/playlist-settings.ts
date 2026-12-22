import type { SourcePlaylistRecipient, SourcePlaylistSettings, SourcePlaylistSettingsChange } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState } from 'react';
import { message } from '@mediamanager/i18n';
import type { createLibraryHub } from './library.ts';
import { searchChoices } from './choice-search.ts';

type Access = SourcePlaylistRecipient['access'];
type Prompt = 'discard' | 'reload' | 'share';
type Failure = 'catalog:listChanged' | 'catalog:playlistPermission' | 'catalog:playlistUnconfirmed'
  | 'library:expired' | 'library:requestError';
export type PlaylistEditorClient = Pick<ReturnType<typeof createLibraryHub>, 'playlistSettings' | 'savePlaylistSettings'>;
export interface PlaylistEditorProps {
  client: PlaylistEditorClient;
  slot: string;
  revision: string;
  id: string;
  close(outcome: 'cancel' | 'reload' | 'saved'): void;
}

function accessLabel(access: Access) {
  return message(access === 'edit' ? 'catalog:playlistEdit' : access === 'read' ? 'catalog:playlistView' : 'catalog:playlistDefault');
}

function editorRows(people: readonly SourcePlaylistRecipient[], changes: ReadonlyMap<string, Access>) {
  const names = new Set<string>(), repeated = new Set<string>();
  for (const { name } of people) {
    if (!name) continue;
    if (names.has(name)) repeated.add(name);
    names.add(name);
  }
  return people.map(person => {
    const { id, name, access } = person;
    const label = !name ? id : repeated.has(name) ? name + ' · ' + id : name;
    const levels: Access[] = name ? ['none', 'read', 'edit'] : ['none', access];
    const value = changes.get(id) ?? access;
    return { id, label, value, previous: access, changed: value !== access,
      choices: levels.map(level => ({ value: level, label: accessLabel(level) })) };
  });
}

function problem(reason: unknown, writing: boolean): Failure {
  const code = reason instanceof Error ? reason.message : '';
  if (code === 'unauthorized') return 'library:expired';
  if (code === 'forbidden') return 'catalog:playlistPermission';
  if (code === 'configuration-changed') return 'catalog:listChanged';
  return writing ? 'catalog:playlistUnconfirmed' : 'library:requestError';
}

export function usePlaylistEditor({ client, slot, revision, id, close }: PlaylistEditorProps) {
  const [settings, set] = useState<SourcePlaylistSettings>();
  const [name, rename] = useState('');
  const [published, publish] = useState<boolean>();
  const [changes, change] = useState(new Map<string, Access>());
  const [query, search] = useState('');
  const [failed, fail] = useState<Failure>();
  const [prompt, ask] = useState<Prompt>();
  const [status, progress] = useState<'read' | 'write' | 'ready'>('read');
  const generation = useRef(0), writing = useRef(false), refresh = useRef(false);
  async function load() {
    const serial = ++generation.current;
    progress('read'); fail(undefined); ask(undefined); set(undefined);
    search(''); change(new Map()); rename(''); publish(undefined);
    try {
      const current = await client.playlistSettings(slot, revision, id);
      if (serial !== generation.current) return;
      if (current.id !== id || !current.title.trim()) throw new Error('response');
      set(current); rename(current.title); publish(current.public);
    } catch (reason) {
      if (serial === generation.current) { refresh.current = true; fail(problem(reason, false)); }
    } finally { if (serial === generation.current) progress('ready'); }
  }
  useEffect(() => {
    void load();
    return () => { ++generation.current; };
  }, [client, slot, revision, id]);

  const people = editorRows(settings?.recipients ?? [], changes);
  const permissions = people.filter(row => row.changed);
  const visibility = published !== settings?.public;
  const sharing = visibility || !!permissions.length;
  const dirty = !!settings && (name.trim() !== settings.title || sharing);
  const busy = status !== 'ready', disabled = busy || !!failed;
  const valid = dirty && !disabled && !!name.trim() && !/[\x00-\x1f]/.test(name);
  const { results, searching } = searchChoices(people, query, row => row.id);
  const leave = () => { ++generation.current; close(refresh.current ? 'reload' : 'cancel'); };
  function back() {
    if (writing.current) return;
    if (prompt) ask(undefined);
    else if (dirty) ask('discard');
    else leave();
  }
  function update(id: string, value: Access) {
    if (disabled) return;
    change(before => new Map(before).set(id, value));
  }
  async function save(confirmed = false) {
    if (!settings || !valid || writing.current) return;
    if (sharing && !confirmed) { ask('share'); return; }
    const serial = ++generation.current;
    const input: SourcePlaylistSettingsChange = { expected: settings };
    if (name.trim() !== settings.title) input.name = name.trim();
    if (visibility) input.public = published;
    if (permissions.length) input.permissions = permissions.map(row => ({ id: row.id, access: row.value }));
    refresh.current = true; writing.current = true;
    progress('write'); ask(undefined);
    try {
      const result = await client.savePlaylistSettings(slot, revision, input);
      if (serial !== generation.current) return;
      if (result.id !== id || result.title !== name.trim()) throw new Error('configuration-changed');
      close('saved');
    } catch (reason) {
      if (serial !== generation.current) return;
      const error = problem(reason, true);
      // A revoked grant retires the directory immediately. A stale draft
      // remains readable, but it can never be resubmitted without a reload.
      if (error === 'library:expired' || error === 'catalog:playlistPermission') {
        set(undefined); change(new Map()); search(''); rename(''); publish(undefined);
      }
      fail(error);
    } finally {
      writing.current = false;
      if (serial === generation.current) progress('ready');
    }
  }
  const confirmation = prompt && {
    title: message(prompt === 'share' ? 'catalog:playlistShareReview' : 'catalog:discard'),
    label: message(prompt === 'share' ? 'home:save' : prompt === 'reload' ? 'catalog:refresh' : 'catalog:discardChanges'),
    changes: prompt !== 'share' ? [] : [
      ...(visibility ? [message(published ? 'catalog:playlistPublic' : 'catalog:playlistPrivate')] : []),
      ...permissions.map(row => row.label + ' · ' + accessLabel(row.previous) + ' → ' + accessLabel(row.value)),
    ],
    destructive: prompt !== 'share',
    accept() {
      if (prompt === 'share') void save(true);
      else if (prompt === 'reload') void load();
      else leave();
    },
  };
  return { title: message('catalog:playlistSettings'), settings, name, rename, published, publish, busy,
    failed, dirty, disabled, valid, back, confirmation, query, search, update, results, searching,
    searchable: people.length >= 10, save: () => void save(), retry: () => dirty ? ask('reload') : void load() };
}
