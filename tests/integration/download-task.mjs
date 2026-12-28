import assert from 'node:assert/strict';

export async function restoreDownloadOptions({ request, provision }, original, fields) {
  const { ItemId: Id, LibraryOptions } = original;
  assert.ok(Id && LibraryOptions);
  await provision('/Library/VirtualFolders/LibraryOptions', { Id, LibraryOptions });
  const folders = await (await request('Library/VirtualFolders')).json();
  const restored = folders.find(folder => folder.ItemId === Id);
  assert.ok(restored);
  for (const field of ['PathInfos', ...fields]) {
    assert.deepEqual(restored.LibraryOptions[field], LibraryOptions[field], 'Restore ' + original.Name + ' ' + field);
  }
}

export async function downloadTask(account, runtime, key) {
  const task = (await account.loadAdminState('tasks')).pages.find(page => page.labelKey === 'server:' + key);
  assert.ok(task, key);
  return async () => {
    const id = task.value.slice(5);
    const view = await account.loadAdminState(task.value);
    const complete = Promise.withResolvers();
    const done = ({ Result }) => { if (Result.Id === id) complete.resolve(Result.Status); };
    const signal = AbortSignal.timeout(60_000);
    const timeout = () => complete.resolve(signal.reason);
    runtime.tasks.on('completed', done);
    signal.addEventListener('abort', timeout, { once: true });
    try {
      const action = await account.performAdminAction('startTask:' + id, {}, view.baselineSnapshot);
      assert.equal(action.messageCode, 'task.start');
      assert.equal(await complete.promise, 'Completed');
      assert.equal((await runtime.tasks.get(id)).LastExecutionResult.Status, 'Completed');
    } finally {
      runtime.tasks.off('completed', done);
      signal.removeEventListener('abort', timeout);
    }
  };
}
