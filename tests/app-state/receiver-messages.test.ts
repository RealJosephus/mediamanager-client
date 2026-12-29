import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { SourceMediaCard, SourceReceiverEvent } from '../../packages/plugin-sdk/src/index.ts';
import { openPlaybackReceiver, receiverVideoQueue, type ReceiverMessage, type ReceiverPreview } from '../../packages/app-state/src/playback-receiver.ts';

test('overlay commands stay with the video that received the frame and never reach audio or replacement clips', async t => {
  const rendered: string[] = [], published: boolean[][] = [];
  let send!: (command: SourceReceiverEvent) => void;
  const pending = Promise.withResolvers<void>(), decoding = Promise.withResolvers<void>();
  let delay = false;
  const receiver = openPlaybackReceiver({
    realtimeSlots: () => [{ slotId: 'desk', url: 'wss://source.invalid/', messageTypeField: 'type',
      deviceMessageTypes: ['device'], invalidationTypes: {} }],
    setPlaybackReceiver: async (_slot, enabled, controls) => {
      if (enabled) published.push([!!controls?.statistics, !!controls?.onScreenDisplay, !!controls?.fullscreen]);
    },
    decodeDeviceCommand: async (_id, frame) => {
      if (delay) { decoding.resolve(); await pending.promise; }
      return frame as SourceReceiverEvent;
    },
  }, 'desk', () => {}, async command => { rendered.push(command.type); }, (notify, receive) => {
    send = command => receive('desk', command);
    return { close: async () => {}, replace: slots => {
      if (slots.length) notify({ type: 'connected', slotId: 'desk' });
    } };
  });
  t.after(() => { pending.resolve(); return receiver.close(); });
  receiver.enable(true);
  await tick();
  send({ type: 'toggle-osd' });
  const tracks = { audio: [1], subtitle: [] };
  const video = { ...tracks, toggleStatistics() { rendered.push('stats'); }, toggleControls() { rendered.push('controls'); },
    toggleFullscreen() { rendered.push('fullscreen'); } };
  receiver.output(undefined, video);
  await tick();
  send({ type: 'toggle-stats' });
  send({ type: 'toggle-osd' });
  send({ type: 'toggle-fullscreen' });
  await tick();
  delay = true;
  send({ type: 'toggle-stats' });
  send({ type: 'toggle-fullscreen' });
  await decoding.promise;
  receiver.output(undefined, { ...video });
  pending.resolve();
  await tick();
  receiver.output(undefined, tracks);
  send({ type: 'toggle-osd' });
  send({ type: 'toggle-stats' });
  send({ type: 'toggle-fullscreen' });
  send({ type: 'pause' });
  await tick();
  assert.deepEqual(rendered, ['stats', 'controls', 'fullscreen', 'pause']);
  assert.deepEqual(published, [[false, false, false], [true, true, true], [false, false, false]]);
});

test('only the latest idle preview can finish and neither dismissal nor playback waits for a lookup', async t => {
  const reads: { id: string; signal: AbortSignal; result: ReturnType<typeof Promise.withResolvers<SourceMediaCard>> }[] = [];
  const playing = Promise.withResolvers<void>();
  const commands: string[] = [], shown: Array<ReceiverPreview | undefined> = [];
  let send!: (command: SourceReceiverEvent) => void;
  let idle = true;
  const receiver = openPlaybackReceiver({
    realtimeSlots: () => [{ slotId: 'desk', url: 'wss://source.invalid/', messageTypeField: 'type',
      deviceMessageTypes: ['device'], invalidationTypes: {} }],
    setPlaybackReceiver: async (_slot, enabled, controls) => {
      if (enabled) assert.equal(controls?.itemPreviews, true);
    },
    decodeDeviceCommand: async (_id, message) => message as SourceReceiverEvent,
    receiverPreview: async (slot, id, signal) => {
      assert.equal(slot, 'desk');
      assert.ok(signal);
      const result = Promise.withResolvers<SourceMediaCard>();
      reads.push({ id, signal, result });
      return result.promise;
    },
  }, 'desk', () => {}, async command => {
    commands.push(command.type);
    if (command.type === 'play') { await playing.promise; idle = false; }
    if (command.type === 'stop') idle = true;
  }, (notify, receive) => {
    send = command => receive('desk', command);
    return { close: async () => {}, replace: slots => {
      if (slots.length) notify({ type: 'connected', slotId: 'desk' });
    } };
  }, undefined, false, { idle: () => idle, show: value => shown.push(value) });
  t.after(() => { playing.resolve(); return receiver.close(); });
  const mirror = (itemId: string) => send({ type: 'preview', itemId });
  function finish(index: number) {
    const { id, result } = reads[index]!;
    result.resolve({ id, kind: 'series', title: id, overview: '', position: 0, duration: 0, playable: false });
  }
  receiver.enable(true);
  await tick();
  mirror('first');
  await tick();
  const old = shown.at(-1)!;
  assert.equal(old.state, 'loading');
  mirror('second');
  await tick();
  assert.ok(reads[0]!.signal.aborted);
  reads[1]!.result.reject(Error('offline'));
  await tick();
  const failed = shown.at(-1);
  assert.ok(failed?.state === 'failed');
  failed.retry();
  await tick();
  finish(2);
  await tick();
  const ready = shown.at(-1);
  assert.ok(ready?.state === 'ready');
  assert.equal(ready.card.id, 'second');
  finish(0);
  old.dismiss();
  failed.retry();
  await tick();
  assert.equal(shown.at(-1), ready);
  ready.dismiss();
  assert.equal(shown.at(-1), undefined);
  mirror('slow');
  await tick();
  send({ type: 'play', itemId: 'video', position: 0 });
  mirror('during open');
  await tick();
  assert.ok(reads[3]!.signal.aborted);
  assert.deepEqual(commands, ['play']);
  playing.resolve();
  await tick();
  mirror('during playback');
  send({ type: 'stop' });
  await tick();
  assert.deepEqual(commands, ['play', 'stop']);
  mirror('private');
  await tick();
  assert.deepEqual(reads.map(row => row.id), ['first', 'second', 'second', 'slow', 'private']);
  receiver.enable(false);
  assert.ok(reads[4]!.signal.aborted);
  receiver.enable(true);
  finish(4);
  finish(3);
  await tick();
  assert.equal(shown.at(-1), undefined);
});

test('continuations report only the current occurrence and keep replay and track choices private', () => {
  const entries = [{ itemId: 'film', queueId: 'a', versionId: 'cut', audio: 7 }, { itemId: 'film', queueId: 'b', subtitle: 4 }];
  const queue = { entries, original: [...entries].reverse(), index: 1, shuffled: true, repeat: 'one' as const };
  assert.deepEqual(receiverVideoQueue(queue, 'second-file'), {
    entries: [{ itemId: 'film', queueId: 'a' }, { itemId: 'second-file', queueId: 'b' }],
    index: 1, shuffled: true, repeat: 'one',
  });
  assert.equal(queue.entries[1]?.itemId, 'film');
  assert.equal(queue.original[0]?.subtitle, 4);
});

test('a late continuation cannot start after an authorized replacement, stop or receiver withdrawal', async () => {
  for (const action of ['play', 'stop', 'withdraw', 'pause'] as const) {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let send!: (command: SourceReceiverEvent) => void;
    const log: string[] = [];
    const receiver = openPlaybackReceiver({
      realtimeSlots: () => [{ slotId: 'slot', url: 'wss://source.invalid/', messageTypeField: 'type',
        deviceMessageTypes: ['device'], invalidationTypes: {} }],
      setPlaybackReceiver: async () => {},
      decodeDeviceCommand: async (_id, message) => message as SourceReceiverEvent,
    }, 'slot', () => {}, async command => { log.push(command.type); }, (notify, receive) => {
      send = command => receive('slot', command);
      return { close: async () => {}, replace: slots => {
        if (slots.length) notify({ type: 'connected', slotId: 'slot' });
      } };
    });
    receiver.enable(true);
    await tick();
    const part = receiver.transition(() => true, async active => {
      entered.resolve();
      await finish.promise;
      if (active()) log.push('second');
    });
    await entered.promise;
    if (action === 'withdraw') receiver.enable(false);
    else if (action === 'play') send({ type: 'play', itemId: 'other', position: 0 });
    else send({ type: action });
    await tick();
    assert.deepEqual(log, []);
    finish.resolve();
    await part;
    await tick();
    await receiver.close();
    assert.deepEqual(log, action === 'withdraw' ? [] : action === 'pause' ? ['second', 'pause'] : [action]);
  }
});

test('receiver sound survives silent items without leaking across sessions', async () => {
  const receiver = openPlaybackReceiver({
    realtimeSlots: () => [], setPlaybackReceiver: async () => {}, decodeDeviceCommand: async () => undefined,
  }, 'slot', () => {}, async () => {}, () => ({ replace() {}, close: async () => {} }));
  assert.equal(receiver.savedSound(), undefined);
  receiver.output({ volume: 39, muted: false });
  receiver.output({ volume: 0, muted: true });
  receiver.output();
  receiver.output({ volume: NaN });
  const snapshot = receiver.savedSound()!;
  assert.deepEqual(snapshot, { volume: 0, muted: true });
  snapshot.volume = 100;
  receiver.output({ muted: false });
  assert.deepEqual(receiver.savedSound(), { volume: 0, muted: false });
  await receiver.close();
  receiver.output({ volume: 72 });
  assert.equal(receiver.savedSound(), undefined);
});

test('receiver notices expire independently of media opens and do not survive a change of authority', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log: string[] = [], shown: Array<ReceiverMessage | undefined> = [];
  let send!: (command: SourceReceiverEvent) => void;
  const opening = Promise.withResolvers<void>();
  const receiver = openPlaybackReceiver({
    realtimeSlots: () => [{ slotId: 'slot', url: 'wss://source.invalid/', messageTypeField: 'type',
      deviceMessageTypes: ['device'], invalidationTypes: {} }],
    setPlaybackReceiver: async (_slot, enabled, controls) => {
      if (enabled) assert.equal(controls?.messages, true);
    },
    decodeDeviceCommand: async (_id, message) => message as SourceReceiverEvent,
  }, 'slot', state => log.push(state), async command => {
    assert.equal(command.type, 'play');
    await opening.promise;
  }, (notify, receive) => {
    send = command => receive('slot', command);
    return { close: async () => {}, replace: slots => {
      if (slots.length) notify({ type: 'connected', slotId: 'slot' });
    } };
  }, message => shown.push(message));
  t.after(() => { opening.resolve(); return receiver.close(); });
  receiver.enable(true);
  await tick();
  assert.equal(log.at(-1), 'listening');
  send({ type: 'play', itemId: 'test', position: 0 });
  send({ type: 'message', text: 'x'.repeat(4097) });
  send({ type: 'message', text: 'First' });
  send({ type: 'message', text: 'Expired in queue', timeoutMs: 100 });
  send({ type: 'message', text: 'Second', timeoutMs: 500 });
  await tick();
  assert.equal(shown.length, 1);
  assert.equal(shown[0]?.text, 'First');
  t.mock.timers.tick(150);
  shown[0]!.dismiss();
  shown[0]!.dismiss();
  assert.equal(shown.at(-1)?.text, 'Second');
  t.mock.timers.tick(350);
  assert.equal(shown.at(-1), undefined);
  send({ type: 'message', text: 'Pending' });
  send({ type: 'message', text: 'Private' });
  await tick();
  const pending = shown.at(-1)!;
  assert.equal(pending.text, 'Pending');
  receiver.enable(false);
  assert.equal(shown.at(-1), undefined);
  pending.dismiss();
  receiver.enable(true);
  opening.resolve();
  await tick();
  assert.equal(shown.at(-1), undefined);
  assert.equal(log.at(-1), 'listening');
});
