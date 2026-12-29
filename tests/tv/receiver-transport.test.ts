import assert from 'node:assert/strict';
import test from 'node:test';
import { receiverCommands, seekReceiver } from '../../apps/tv/receiver-transport.ts';

type Options = Parameters<typeof seekReceiver>[1];
function receiver() {
  const writes: [number, number][] = [], rewound: number[] = [];
  let seeking = 0;
  const options: Options = {
    revision: 5, back: 10, forward: 30, pending: { current: null },
    active: () => true,
    clock: async () => ({ trackRevision: 5, time: 23, duration: 60, seekable: true }),
    seek: async (id, seconds) => { assert.equal(seeking, 1); writes.push([id, seconds]); return true; },
    beginSeek() { seeking++; return () => { seeking--; }; },
    rewound(seconds) { rewound.push(seconds); },
  };
  return { options, writes, rewound, seeking: () => seeking };
}

test('a TV binding drains startup commands in order, preserves native errors and retires queued work on detach', async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const received: string[] = [];
  let send!: (command: string) => Promise<void>;
  const detach = receiverCommands<string>(receive => {
    send = receive;
    return () => received.push('detached');
  }, async command => {
    received.push(command);
    if (command === 'pause') { started.resolve(); await finish.promise; throw Error('Playback changed'); }
    if (command === 'seek') detach();
  });
  const rejected = assert.rejects(send('pause'), /Playback changed/);
  const seek = send('seek'), resume = send('resume');
  await started.promise;
  assert.deepEqual(received, ['pause']);
  finish.resolve();
  await Promise.all([rejected, seek, resume]);
  assert.deepEqual(received, ['pause', 'seek', 'detached']);
});

test('absolute and relative receiver seeks share the in-flight target until native playback catches up', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const r = receiver();
  const send = (command: Parameters<typeof seekReceiver>[0]) => seekReceiver(command, r.options);
  await send({ type: 'seek', position: 11.25 });
  await send({ type: 'fast-forward' });
  await send({ type: 'rewind' });
  await send({ type: 'seek-relative', offset: -50 });
  await send({ type: 'rewind' });
  assert.deepEqual(r.writes, [[5, 11.25], [5, 41.25], [5, 31.25], [5, 0]]);
  assert.deepEqual(r.rewound, [10, 31.25]);
  context.mock.timers.tick(1001);
  await send({ type: 'seek-relative', offset: 5 });
  assert.deepEqual(r.writes.at(-1), [5, 28]);
  assert.equal(r.seeking(), 0);
});

test('receiver seeks never acknowledge invalid positions, a retired decoder or failed bridge calls', async () => {
  const r = receiver();
  for (const position of [-1, 60.01, Infinity, NaN]) await assert.rejects(
    seekReceiver({ type: 'seek', position }, r.options), /position/);
  await assert.rejects(seekReceiver({ type: 'seek-relative', offset: NaN }, r.options), /position/);
  const back = (change: Partial<Options>) => seekReceiver({ type: 'rewind' }, { ...r.options, ...change });
  await assert.rejects(back({ active: () => false }), /configuration-changed/);
  await assert.rejects(back({ revision: 6 }), /configuration-changed/);
  await assert.rejects(back({ seek: async () => false }), /configuration-changed/);
  await assert.rejects(back({ seek: async () => { throw Error('expired'); } }), /expired/);
  assert.equal(r.seeking(), 0);
  assert.equal(r.options.pending.current, null);
  assert.deepEqual(r.rewound, []);
  const clock = async () => ({ trackRevision: 5, time: 32, duration: 60, seekable: false });
  await assert.rejects(back({ clock }), /unavailable/);
  const replacements: number[] = [];
  await back({ clock, reposition: seconds => replacements.push(seconds) });
  assert.deepEqual(replacements, [22]);
  assert.deepEqual(r.writes, []);
});
