import assert from 'node:assert/strict';

export async function verifyFixedLayout(account, count) {
  const initial = await account.presentation({ television: false });
  assert.equal(initial.home.format, 'fixed');
  const editor = await account.homeEditor(initial.revision);
  assert.equal(editor.blocks.length, count);
  assert.ok(editor.blocks.every(row => row.implicitDefault && row.defaultValue));
  assert.equal(editor.readOnly, false);
  const disabled = await account.editHome(editor.revision, { action: 'replace', values: editor.blocks.map(() => 'none') });
  assert.equal(disabled.home.allDisabled, true);
  assert.deepEqual(disabled.home.sections, []);
  const television = await account.presentation({ television: true });
  assert.equal(television.home.allDisabled, true);
  assert.deepEqual(television.home.sections.map(row => [row.kind, row.temporary]), count === 10 ? [['libraries', true]] : []);
  const hidden = await account.homeEditor(television.revision);
  assert.deepEqual(hidden.blocks.map(row => row.value), editor.blocks.map(row => row.defaultValue === 'none' ? 'default' : 'none'));
  const values = hidden.blocks.map(() => 'default');
  const changed = await account.editHome(hidden.revision, { action: 'replace', values });
  assert.equal(changed.home.allDisabled, false);
  assert.equal(changed.home.sections[0].kind, 'libraries');
  assert.ok(!changed.home.sections.some(row => row.temporary));
  const fresh = await account.presentation({ television: false });
  const reopened = await account.homeEditor(fresh.revision);
  assert.deepEqual(reopened.blocks.map(row => row.value), values);
  assert.deepEqual(fresh.home.sections.map(row => row.kind).slice(0, 3), ['libraries', 'resume-video', 'resume-audio']);
}

export async function verifyServerLayout(account) {
  const initial = await account.presentation({ television: false });
  assert.equal(initial.home.format, 'dynamic');
  const editor = await account.homeEditor(initial.revision);
  const ids = editor.blocks.map(block => block.id);
  assert.ok(ids.length > 1 && !editor.readOnly);
  const title = 'Evening listening';
  const added = await account.editHome(editor.revision, { action: 'save', block: {
    id: '', value: 'resume-audio', title, imagePreference: 'primary', display: 'television', direction: 'vertical',
  } });
  assert.ok(!added.home.sections.some(row => row.title === title));
  const tv = await account.presentation({ television: true });
  const section = tv.home.sections.find(row => row.title === title);
  assert.equal(section?.kind, 'resume-audio');
  assert.equal(section.direction, 'vertical');
  assert.equal(section.imagePreference, 'primary');
  const created = await account.homeEditor(tv.revision);
  const block = created.blocks.find(row => row.title === title);
  assert.ok(block && !ids.includes(block.id));
  assert.equal(block.display, 'television');
  const moved = await account.editHome(created.revision, { action: 'move', id: block.id, index: 0 });
  const first = await account.homeEditor(moved.revision);
  assert.deepEqual(first.blocks.map(row => row.id), [block.id, ...ids]);
  const edited = await account.editHome(first.revision, { action: 'save', block: {
    ...block, display: 'standard', title: 'Office listening',
  } });
  assert.ok(!edited.home.sections.some(row => row.originId === block.id));
  const web = await account.presentation({ television: false });
  assert.equal(web.home.sections.find(row => row.originId === block.id)?.title, 'Office listening');
  const current = await account.homeEditor(web.revision);
  const last = await account.editHome(current.revision, { action: 'move', id: block.id, index: ids.length });
  const after = await account.homeEditor(last.revision);
  assert.deepEqual(after.blocks.map(row => row.id), [...ids, block.id]);
  const removed = await account.editHome(after.revision, { action: 'delete', id: block.id });
  assert.deepEqual((await account.homeEditor(removed.revision)).blocks.map(row => row.id), ids);
}
