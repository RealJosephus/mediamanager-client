import assert from 'node:assert/strict';
import test from 'node:test';
import { appendCards, homeRows, homeSlots, populateRows, type AccountHome, type HomePage } from '../../packages/app-state/src/home.ts';
import type { SourceHomeKind, SourceMediaCard } from '../../packages/plugin-sdk/src/index.ts';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { searchGroupStore, searchSources } from '../../packages/app-state/src/search-scope.ts';
import { catalogIdentifiers, libraryTargets } from '../../packages/app-state/src/catalog.ts';
import { readFile } from 'node:fs/promises';
import { validatePluginManifest } from '../../packages/plugin-sdk/src/index.ts';

test('overlapping search groups retain independent selections and explicit source overrides', async () => {
  const slots = ['a', 'b', 'c'].map(id => ({ ...account(id).slot, capabilities: ['search'] as const }));
  const store = createScopedStorage(createMemoryBackend(), 'client-search', 'groups');
  const open = () => searchGroupStore(() => store, () => slots);
  const group = { id: 'group-cinema', name: 'Cinema', members: ['b', 'c'] };
  await open().saveSearchGroup(group);
  const all = { id: 'libraries', name: '', members: slots.map(s => s.slotId) };
  const groups = [all, ...await open().searchGroups()];
  assert.deepEqual(groups[1], group);
  assert.deepEqual(searchSources(all.members, groups, ['libraries', group.id], {}), ['a', 'b', 'c']);
  assert.deepEqual(searchSources(all.members, groups, ['libraries'], {}), ['a', 'b', 'c']);
  assert.deepEqual(searchSources(all.members, groups, [group.id], { b: false, a: true }), ['a', 'c']);
  assert.deepEqual(searchSources(['a', 'c'], groups, [group.id], { b: true }), ['c']);
  await assert.rejects(open().saveSearchGroup({ ...group, members: ['removed'] }));
  await assert.rejects(open().saveSearchGroup({ ...group, members: ['workspace:../foreign'] }));
  const mixed = { ...group, members: ['local-files', 'workspace:site-example', 'b', 'b'] };
  await open().saveSearchGroup(mixed);
  const saved = await open().searchGroups();
  assert.deepEqual(saved[0]?.members, mixed.members.slice(0, 3));
  assert.deepEqual(searchSources(['local-files', 'b'], saved, [mixed.id], {}), ['local-files', 'b']);
  await open().removeSearchGroup(group.id);
  assert.deepEqual(await open().searchGroups(), []);
  await store.set(group.id, JSON.stringify({ ...group, members: null }));
  await assert.rejects(open().searchGroups(), /invalid-group/);
});

test('a pasted video link addresses only a selected resolver by public identifier', async () => {
  const document = JSON.parse(await readFile('packages/plugins/source-bilibili-api/manifest.json', 'utf8'));
  const check = validatePluginManifest(document);
  assert.ok(check.valid);
  const plugin = { ...check.manifest, enabled: true };
  const source = account('tv'), library = account('library');
  source.slot = { ...source.slot, pluginId: plugin.id };
  for (const row of [source, library]) row.model.search = { groups: ['videos'], empty: 'recent', shortTermHint: false };
  const home = { accounts: [library, source], views: [] };
  const link = 'https://www.bilibili.com/video/BV1abcd12345/?share=private#time';
  const options = { limit: 48, identifiers: catalogIdentifiers(link, [plugin]) };
  assert.deepEqual(options.identifiers, [{ pluginId: plugin.id, id: 'BV1abcd12345' }]);
  const targets = libraryTargets({ type: 'search' }, home, options);
  assert.deepEqual(targets.map(t => [t.slot.slotId, t.identifier]), [['tv', 'BV1abcd12345']]);
  assert.deepEqual(libraryTargets({ type: 'search' }, home, { ...options, sourceIds: ['library'] }), []);
  assert.deepEqual(libraryTargets({ type: 'search' }, home, { limit: 48, text: link }), []);
  assert.deepEqual(catalogIdentifiers(link, [{ ...plugin, enabled: false }]), []);
  assert.deepEqual(catalogIdentifiers('av123', [plugin]), [{ pluginId: plugin.id, id: 'av123' }]);
  for (const text of ['https://b23.tv/abc', 'https://www.bilibili.com/bangumi/play/ep123', 'https://video.test/path']) {
    const identifiers = catalogIdentifiers(text, [plugin]);
    assert.deepEqual(identifiers, []);
    assert.deepEqual(libraryTargets({ type: 'search' }, home, { limit: 48, identifiers }), []);
  }
  assert.equal(catalogIdentifiers('nature', [plugin]), undefined);
  assert.equal(libraryTargets({ type: 'search' }, home, { limit: 48, text: 'nature' }).length, 2);
});

function account(id: string, ...kinds: SourceHomeKind[]): AccountHome {
  return {
    slot: { slotId: id, serverId: id, userId: 'u', serverName: id, pluginId: 'test', deviceId: 'd', enabled: true,
      playable: true, isApiKeyAdmin: false, capabilities: [] },
    model: { administrator: false, revision: '1',
      settings: { skipBackSeconds: 10, skipForwardSeconds: 30, autoplayNext: true, hidePlayedInLatest: false },
      library: { views: [], spoilerPolicy: 'none', inlineSpecials: false, autoJumpSingleFolder: false,
        seriesDisplay: 'seasons', hideMissingEpisodes: true },
      home: { format: 'dynamic', allDisabled: !kinds.length,
        sections: kinds.map((kind, i) => ({ id: String(i), originId: String(i), kind, viewType: i ? 'tiles' : 'spotlight',
          imagePreference: 'auto', direction: 'auto' })) },
    },
  };
}

function card(id: string, versionId = '', activityAt?: string): SourceMediaCard {
  return { kind: 'episode', id, versionId, title: id, playable: true, duration: 123, position: 11, overview: '', activityAt };
}

test('the selected scope never borrows a different identity when offline', () => {
  const { slot } = account('a');
  const scope = { slots: [slot, account('b').slot, { ...slot, slotId: 'admin', isApiKeyAdmin: true },
    { ...slot, slotId: 'discovery', playable: false }], merged: false, activeSlotId: 'a', unavailable: ['a'] };
  assert.deepEqual(homeSlots(scope), [slot]);
  assert.deepEqual(homeSlots({ ...scope, activeSlotId: 'missing' }), []);
  assert.deepEqual(homeSlots({ ...scope, merged: true }).map(s => s.slotId), ['a', 'b']);
});

test('aggregate home preserves template order, section multiplicity and source-local lists', () => {
  const a = account('a', 'resume-audio', 'resume-video', 'playlist', 'resume-video');
  const b = account('b', 'playlist', 'resume-video', 'next-up', 'resume-video');
  const rows = homeRows([a, b], b, true);
  assert.deepEqual(rows.map(row => row.section.kind), ['playlist', 'resume-video', 'next-up', 'resume-video']);
  assert.deepEqual(rows.map(row => row.sources.map(source => source.slot.slotId + source.section.id)),
    [['b0'], ['a1', 'b1'], ['b2'], ['a3', 'b3']]);
  assert.equal(rows[0]?.section.viewType, 'landscape-cards');
  assert.equal(homeRows([b], b, false)[0]?.section.viewType, 'spotlight');
  assert.deepEqual(homeRows([a], account('empty'), true), []);
});

test('resume wins over next up only for the same slot, item and version, even if next up comes first', () => {
  const a = account('a', 'next-up', 'resume-video', 'libraries');
  const b = account('b', 'next-up', 'resume-video');
  const rows = homeRows([a, b], a, true);
  const pages = new Map<string, HomePage>();
  function page(i: number, j: number, ...entries: SourceMediaCard[]) {
    pages.set(rows[i]!.sources[j]!.key, { entries, next: null });
  }
  page(0, 0, card('x'), card('x', 'v2')); page(0, 1, card('x'));
  page(1, 0, card('x', '', '2026-03-01'), card('no date'), card('y', '', '2026-01-01'));
  page(1, 1, card('z', '', '2026-04-01')); page(2, 0);
  const result = populateRows(rows, pages, true);
  assert.deepEqual(result.map(row => row.entries.map(({ card, slot }) => slot.slotId + card.id + card.versionId)),
    [['axv2', 'bx'], ['bz', 'ano date', 'ax', 'ay']]);
  assert.equal(appendCards([card('x')], { entries: [card('x'), card('x', 'v2')], next: 3 }).entries.length, 2);
  pages.set(rows[1]!.sources[1]!.key, { next: 0, entries: [], failed: 'network' });
  assert.equal(populateRows(rows, pages, true)[1]?.failed[0]?.slot.slotId, 'b');
});

test('moving default home blocks preserves their effective contents and unidentified slots stay in place', async () => {
  const { fixedReorder } = await import('../../packages/app-state/src/home-editor.ts');
  const blocks = fixedReorder([
    { id: '0', value: 'default', defaultValue: 'libraries' }, { id: '1', value: 'default', defaultValue: 'resume-video' },
    { id: '2', value: 'unknown' },
  ], 0, 1);
  assert.deepEqual(blocks.map(row => [row.id, row.value]), [['0', 'resume-video'], ['1', 'libraries'], ['2', 'unknown']]);
});

test('paging uses provider cursors after deduplication, and repeated nonadvancing pages stop auto paging', async () => {
  const { acceptPage } = await import('../../packages/app-state/src/catalog.ts');
  const first = acceptPage(undefined, { entries: [card('one')], next: 40 }, 0, false);
  const second = acceptPage(first, { entries: [card('one'), card('two')], next: 80 }, 40, false);
  assert.equal(second.entries.length, 2);
  assert.equal(second.next, 80);
  const stuck = { entries: [card('two')], next: 80 };
  const again = acceptPage(second, stuck, 80, false);
  assert.equal(again.failed, undefined);
  assert.equal(acceptPage(again, stuck, 80, false).failed, 'stalled');
});
