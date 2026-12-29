import assert from 'node:assert/strict';
import test from 'node:test';
import { collectLeaseState, type LeaseDecoder } from '../../apps/tv/lease-handover.ts';
import { trackReports } from '../../apps/tv/source-tracks.ts';

function decoder(trackRevision: number): LeaseDecoder {
  const state = { trackRevision, time: 23, paused: false, ended: false };
  return {
    state, tracks: async () => ({ audio: 2, subtitle: 4 }),
    clock: async () => ({ ...state, time: 26.75, paused: true }),
    savedTracks: () => ({ audio: 3, subtitle: -1 }), interrupted: () => false,
  };
}

test('TV grant renewal reads transport after tracks and follows the current output revision', async () => {
  const a = decoder(1), b = decoder(2), events: string[] = [];
  let bound = a;
  a.tracks = async () => { bound = b; return { audio: 5, subtitle: -1 }; };
  a.clock = async () => { events.push('old clock'); return a.state; };
  b.tracks = async () => { events.push('tracks'); return { audio: 7, subtitle: 6 }; };
  const clock = b.clock;
  b.clock = async () => { events.push('clock'); return clock(); };
  const result = await collectLeaseState(() => bound, () => true);
  assert.deepEqual(events, ['tracks', 'clock']);
  assert.equal(result?.latest, b);
  assert.deepEqual(result?.tracks, { audio: 7, subtitle: 6 });
  assert.equal(result?.time, 26.75);
  assert.equal(result?.paused, true);
});

test('a detached surface preserves the manual selections and returning from Home stays paused', async () => {
  const current = decoder(5);
  current.tracks = async () => { throw Error('Surface detached'); };
  current.interrupted = () => true;
  for (const change of [{ trackRevision: 0 }, { trackRevision: 7 }, { buffering: true }, { timeAvailable: false }, { time: NaN }]) {
    current.clock = async () => ({ ...current.state, time: 0, ...change });
    const result = await collectLeaseState(() => current, () => true);
    assert.deepEqual(result?.tracks, { audio: 3, subtitle: -1 });
    assert.equal(result?.time, 23);
    assert.equal(result?.paused, true);
  }
  current.clock = async () => ({ ...current.state, time: 0 });
  const result = await collectLeaseState(() => current, () => true);
  assert.equal(result?.time, 0, 'a real seek to the beginning is not a missing time');
  assert.equal(result?.paused, true);
});

test('a confirmed track change while reading the renewal clock survives immediate output teardown', async () => {
  const history = trackReports(5);
  const events: string[] = [];
  const current: LeaseDecoder = {
    ...decoder(5),
    get trackChanges() { return history.changes; },
    tracks() {
      events.push('tracks');
      return history.read(() => true, async () => {
        if (events.length > 1) throw Error('Surface detached');
        return { revision: 5, tracks: [] };
      }, () => ({ audio: 2, subtitle: 4 }));
    },
    async clock() {
      events.push('clock');
      if (events.length === 2) {
        history.confirm('subtitle', -1);
        history.confirm('audio', 8);
      }
      return { ...this.state, time: events.length === 2 ? 31 : 42 };
    },
  };
  const result = await collectLeaseState(() => current, () => true);
  assert.deepEqual(events, ['tracks', 'clock', 'tracks', 'clock']);
  assert.deepEqual(result?.tracks, { audio: 8, subtitle: -1 });
  assert.equal(result?.time, 42);
});

test('renewal distinguishes EOF from expiry and discards a decoder read after revocation', async () => {
  const current = decoder(7);
  current.clock = async () => ({ ...current.state, time: 60, ended: true });
  const end = await collectLeaseState(() => current, () => true);
  assert.equal(end?.ended, true);
  assert.equal(end?.time, 60);
  assert.equal(end?.expired, false);
  current.clock = async () => ({ ...current.state, error: 'expired' });
  assert.equal((await collectLeaseState(() => current, () => true))?.expired, true);
  let active = true;
  current.clock = async () => { active = false; return current.state; };
  assert.equal(await collectLeaseState(() => current, () => active), undefined);
});
