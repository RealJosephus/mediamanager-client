import assert from 'node:assert/strict';
import test from 'node:test';
import { readTVSeries } from '../../apps/tv/series.ts';

type Hub = Parameters<typeof readTVSeries>[0];
const primary = { slotId: 'original', itemId: 'shared', pluginId: 'source', serverName: 'First', playable: true, catalogScope: 'first' };
const selected = { ...primary, slotId: 'alternate', serverName: 'Second', catalogScope: 'second' };
const merged = { key: 'series:42', domain: 'series' as const, title: 'Town', overview: '', providerIds: { tmdb: '42' },
  cardSlotId: primary.slotId, cardServerName: primary.serverName, targetSlotId: primary.slotId, targetItemId: primary.itemId,
  playable: true, metadataOnlyFallback: false, playableSources: [primary, selected], allSources: [primary, selected] };
const detail = { id: 'shared', slotId: selected.slotId, title: 'Town', overview: '', seasons: [
  { id: 'special', name: 'Specials', number: 0 }, { id: 'first', name: 'First', number: 1 }, { id: 'last', name: 'Last', number: 2 },
] };

test('TV series refresh keeps the chosen account and season after an edit or watched-state change', async () => {
  const { signal } = new AbortController();
  const requests: Parameters<Hub['seasonEpisodes']>[] = [];
  const hub: Hub = {
    async seriesSeasons(id, slot, selection, owner) {
      assert.equal(owner, signal);
      assert.equal(id, selected.itemId);
      assert.equal(slot, selected.slotId);
      assert.deepEqual(selection, { itemId: id, slotId: slot, pluginId: 'source', catalogScope: 'second',
        domain: 'series', providerIds: { tmdb: '42' } });
      return detail;
    },
    async seasonEpisodes(...args) { requests.push(args); return []; },
  };
  const page = await readTVSeries(hub, detail.id, selected.slotId, merged, 'last', signal);
  assert.equal(page.alternatives, merged);
  assert.equal(page.seasonId, 'last');
  const refreshed = await readTVSeries(hub, page.detail.id, page.detail.slotId, page.alternatives, 'removed', signal);
  assert.equal(refreshed.seasonId, 'first');
  const flat = await readTVSeries({ ...hub, async seriesSeasons() { return { ...detail, display: 'episodes' as const }; } },
    detail.id, selected.slotId, merged, 'last');
  assert.equal(flat.seasonId, undefined);
  assert.deepEqual(requests, [['shared', 'last', 'alternate', signal], ['shared', 'first', 'alternate', signal],
    ['shared', undefined, 'alternate', undefined]]);
});

test('TV rejects late season and episode responses after Back and never follows an unexpected server', async () => {
  for (const stage of ['before', 'series', 'episodes', 'account', 'title']) {
    const owner = new AbortController();
    const cancel = () => owner.abort(new Error('left page'));
    const calls: string[] = [];
    if (stage === 'before') cancel();
    const result = readTVSeries({
      async seriesSeasons() {
        calls.push('series');
        if (stage === 'series') cancel();
        if (stage === 'account') return { ...detail, slotId: primary.slotId };
        if (stage === 'title') return { ...detail, id: 'another' };
        return detail;
      },
      async seasonEpisodes(_id, _season, _slot, signal) {
        assert.equal(signal, owner.signal);
        calls.push('episodes');
        cancel();
        return [];
      },
    }, detail.id, selected.slotId, merged, 'last', owner.signal);
    await assert.rejects(result, stage === 'account' || stage === 'title' ? /response/ : /left page/);
    assert.deepEqual(calls, stage === 'before' ? [] : stage === 'episodes' ? ['series', 'episodes'] : ['series']);
  }
});

test('TV never loads episodes for an unavailable binding or a series rejected by the source identity check', async () => {
  let reads = 0;
  const hub: Hub = {
    async seriesSeasons(_id, _slot, selection) {
      reads++;
      assert.equal(selection?.catalogScope, selected.catalogScope);
      throw new Error('configuration-changed');
    },
    async seasonEpisodes() { assert.fail('Episodes must not be read after a rejected binding'); },
  };
  await assert.rejects(readTVSeries(hub, detail.id, 'missing', merged), /configuration-changed/);
  await assert.rejects(readTVSeries(hub, 'other', selected.slotId, merged), /configuration-changed/);
  assert.equal(reads, 0);
  await assert.rejects(readTVSeries(hub, detail.id, selected.slotId, merged), /configuration-changed/);
  assert.equal(reads, 1);
});
