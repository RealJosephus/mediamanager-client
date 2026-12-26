import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { SourceReceiverEvent } from '../../packages/plugin-sdk/src/index.ts';
import { openPlaybackReceiver, type ReceiverMessage } from '../../packages/app-state/src/playback-receiver.ts';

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
