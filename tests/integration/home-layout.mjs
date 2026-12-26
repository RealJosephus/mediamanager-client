import assert from 'node:assert/strict';

export async function verifyEpisodePreferences(account, reopen) {
  const initial = await account.presentation({ television: false });
  const { maxDaysForNextUp, enableRewatching, showMissingEpisodes } = initial.settings;
  assert.equal(typeof showMissingEpisodes, 'boolean');
  assert.equal(enableRewatching, false);
  assert.equal(maxDaysForNextUp, 365);
  try {
    const changed = await account.updatePresentation(initial.revision, { settings: {
      showMissingEpisodes: !showMissingEpisodes, enableRewatching: true, maxDaysForNextUp: 0,
    } });
    assert.equal(changed.library.hideMissingEpisodes, showMissingEpisodes);
    const next = changed.home.sections.find(section => section.kind === 'next-up');
    assert.ok(next);
    await account.fetchPage(changed.revision, next.id, 0);
    const restored = await reopen();
    const television = await restored.presentation({ television: true });
    assert.equal(television.settings.maxDaysForNextUp, 0);
    assert.equal(television.settings.enableRewatching, true);
    assert.equal(television.settings.showMissingEpisodes, !showMissingEpisodes);
    await restored.nextUp(0);
  } finally {
    const current = await account.presentation({ television: false });
    await account.updatePresentation(current.revision, { settings: { maxDaysForNextUp, enableRewatching, showMissingEpisodes } });
  }
}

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

export async function verifyServerLayout(account, movieTitle) {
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
  const down = await account.editHome(current.revision, { action: 'move', id: block.id, index: 1 });
  const adjacent = await account.homeEditor(down.revision);
  assert.deepEqual(adjacent.blocks.map(row => row.id), [ids[0], block.id, ...ids.slice(1)]);
  const up = await account.editHome(adjacent.revision, { action: 'move', id: block.id, index: 0 });
  const restored = await account.homeEditor(up.revision);
  assert.deepEqual(restored.blocks.map(row => row.id), [block.id, ...ids]);
  const last = await account.editHome(restored.revision, { action: 'move', id: block.id, index: ids.length });
  const after = await account.homeEditor(last.revision);
  assert.deepEqual(after.blocks.map(row => row.id), [...ids, block.id]);
  const removed = await account.editHome(after.revision, { action: 'delete', id: block.id });
  const reset = await account.homeEditor(removed.revision);
  assert.deepEqual(reset.blocks.map(row => row.id), ids);
  assert.ok(reset.criteria.types.includes('movies'));
  const find = async (group, label) => {
    const choices = await account.homeCandidates(reset.revision, { group, offset: 0, types: ['movies'] });
    const entry = choices.entries.find(option => option.label === label);
    assert.ok(entry, group + ' must include ' + label);
    return entry.value;
  };
  const genre = await find('genres', 'Travel'), tag = await find('tags', 'Alpine');
  const criteria = { types: ['movies'], libraries: ['movies'], tags: [tag], genres: [genre], sort: 'title', descending: true };
  const filtered = await account.editHome(reset.revision, { action: 'save', block: {
    id: '', value: 'items', title: 'Mountain journeys', criteria,
  } });
  const row = filtered.home.sections.find(section => section.title === 'Mountain journeys');
  assert.ok(row);
  const page = await account.fetchPage(filtered.revision, row.id, 0);
  assert.deepEqual(page.entries.map(item => item.title), [movieTitle]);
  const read = await account.homeEditor(filtered.revision);
  const itemBlock = read.blocks.find(block => block.id === row.originId);
  assert.ok(itemBlock);
  for (const [field, value] of Object.entries(criteria)) assert.deepEqual(itemBlock.criteria[field], value, field);
  for (const [group, label] of [['genres', 'Travel'], ['tags', 'Alpine']]) {
    const saved = itemBlock.criteria[group];
    const selection = await account.homeCandidates(read.revision, { group, offset: 0, types: ['movies'], saved });
    assert.deepEqual(selection, { entries: [{ value: saved[0], label }], next: null });
  }
  const finished = await account.editHome(read.revision, { action: 'delete', id: itemBlock.id });
  assert.deepEqual((await account.homeEditor(finished.revision)).blocks.map(row => row.id), ids);
}
