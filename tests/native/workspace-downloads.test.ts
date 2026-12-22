import assert from 'node:assert/strict';
import test from 'node:test';

test('workspace downloads lose the native surface and outstanding bytes with their originating profile', async t => {
  const calls: string[] = [];
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const bookRequest = Promise.withResolvers<void>(), returnBytes = Promise.withResolvers<void>();
  const bridge = {
    async invoke(method: string, args?: { request: { operation: string } }) {
      if (method === 'playback_status') return { title: null };
      if (method === 'stop') { calls.push('stop'); return; }
      assert.equal(method, 'web_engine');
      const command = args!.request;
      assert.equal('signal' in command, false);
      calls.push(command.operation);
      if (command.operation === 'pending') { entered.resolve(); await finish.promise; }
      if (command.operation === 'playDownload') { opened.resolve(); await release.promise; }
      if (command.operation === 'readBookRange') {
        bookRequest.resolve();
        await returnBytes.promise;
        return { data: 'AQID' };
      }
    },
  };
  Object.defineProperty(globalThis, 'window', { value: { __TAURI_INTERNALS__: bridge }, configurable: true });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const { nativeWebStage } = await import('../../apps/web/src/native-stage.ts');
  const stage = nativeWebStage('workspace');
  const id = 'a'.repeat(32), profile = 'b'.repeat(32), revision = 'c'.repeat(64);
  await stage.open();
  const waiting = new AbortController();
  const queued = stage.request({ operation: 'pending' });
  await entered.promise;
  const deletion = stage.request({ operation: 'deleteDownload' }, waiting.signal);
  waiting.abort();
  finish.resolve();
  await Promise.all([queued, assert.rejects(deletion, { name: 'AbortError' })]);
  assert.deepEqual(calls, ['begin', 'pending']);

  const opening = new AbortController();
  const play = stage.playDownload(profile, id, revision, opening.signal);
  await opened.promise;
  opening.abort();
  release.resolve();
  await assert.rejects(play, { name: 'AbortError' });
  await stage.request({ operation: 'deleteProfile' });
  assert.deepEqual(calls.slice(-4), ['playDownload', 'stop', 'present', 'deleteProfile']);

  const reading = new AbortController();
  const source = await stage.readBook(profile, id, 'book.pdf', 3, revision, reading.signal);
  const read = () => source.read(0, 3, new AbortController().signal);
  const pending = read();
  await bookRequest.promise;
  reading.abort();
  returnBytes.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(read(), { name: 'AbortError' });
  await stage.request({ operation: 'deleteProfile' });
  assert.deepEqual(calls.slice(-3), ['readBookRange', 'present', 'deleteProfile']);

  const movie = new AbortController();
  await stage.playDownload(profile, id, revision, movie.signal);
  await assert.rejects(stage.resume(reading.signal), /closed/);
  movie.abort();
  await stage.request({ operation: 'deleteProfile' });
  assert.deepEqual(calls.slice(-4), ['playDownload', 'stop', 'present', 'deleteProfile']);

  const current = new AbortController();
  await stage.playDownload(profile, id, revision, current.signal);
  await stage.close();
  assert.deepEqual(calls.slice(-3), ['playDownload', 'stop', 'shutdown']);
});
