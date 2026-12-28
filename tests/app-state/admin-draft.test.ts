import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceAdminState } from '../../packages/plugin-sdk/src/index.ts';
import { checkedActionDraftKeys, pathDraftKey, refreshDraft, resetSubmittedSecrets } from '../../packages/app-state/src/admin-draft.ts';

function baseline(values: Record<string, unknown>, editableFields = Object.keys(values)): SourceAdminState {
  return { schema: { version: 1, sections: [{ id: 'group', title: 'Settings',
    fields: Object.keys(values).map(id => ({ id, label: id, kind: 'text' })) }] },
    values, editableFields, baselineSnapshot: {} };
}

test('refresh refuses to reinterpret a ranked draft when the source changes the choice set or order semantics', () => {
  const state = (ordered: boolean, codes = ['fr', 'es', 'en']): SourceAdminState => ({
    ...baseline({ codes: ['en', 'fr'] }),
    schema: { version: 1, sections: [{ id: 'group', title: 'Settings', fields: [
      { id: 'codes', kind: 'multiselect', label: 'Preferences', ordered, options: codes.map(value => ({ value, label: value })) },
    ] }] },
  });
  const draft = { codes: ['fr', 'en'] };
  assert.deepEqual(refreshDraft(state(true), draft, state(true)).pending, ['codes']);
  for (const changed of [state(false), state(true, ['en', 'es'])]) {
    const next = refreshDraft(state(true), draft, changed);
    assert.deepEqual(next.locked, ['codes']);
    assert.deepEqual(next.values.codes, ['en', 'fr']);
  }
});

test('a disputed save drops submitted secrets before refresh and preserves independent drafts', () => {
  const before = baseline({ name: 'one', note: '', key: '', token: '' });
  const state: SourceAdminState = { ...before, schema: { version: 1, sections: [
    { id: 'target', title: 'Target', fields: [{ id: 'name', label: 'Name', kind: 'text' },
      { id: 'key', label: 'Key', kind: 'secret' }, { id: 'note', label: 'Note', kind: 'text' }] },
    { id: 'other', title: 'Other', fields: [{ id: 'token', label: 'Token', kind: 'secret' }] },
  ] } };
  const draft = { name: 'one', note: 'pending', key: 'secret', token: 'unrelated' };
  const safe = resetSubmittedSecrets(state, draft, { key: 'secret', note: 'pending' });
  assert.deepEqual(safe, { ...draft, key: '' });
  assert.equal(draft.key, 'secret');
  assert.equal(resetSubmittedSecrets(state, draft, { note: 'pending' }), draft);
  const latest = { ...state, values: { ...state.values, name: 'two' } };
  assert.deepEqual(refreshDraft(state, safe, latest).values, { ...safe, name: 'two' });
  const suspended = resetSubmittedSecrets(state, draft, draft);
  assert.deepEqual(refreshDraft(state, suspended, latest), {
    values: { name: 'two', note: 'pending', key: '', token: '' }, pending: ['note'], locked: [],
  });
});

test('record drafts follow label translations but never switch column identities or permissions', () => {
  const state = (id: string, label: string, disabled: boolean): SourceAdminState => ({
    ...baseline({ locations: [] }),
    schema: { version: 1, sections: [{ id: 'edit', title: 'Place', fields: [{
      id: 'locations', kind: 'record-list', label, columns: [{ id, label, options: [{ value: 'west', label, disabled }] }],
    }] }] },
  });
  const before = state('area', 'Region', false);
  const draft = { locations: [{ area: 'west' }] };
  assert.deepEqual(refreshDraft(before, draft, state('area', 'Territory', false)).values, draft);
  for (const next of [state('code', 'Region', false), state('area', 'Region', true)]) {
    assert.deepEqual(refreshDraft(before, draft, next), { values: { locations: [] }, pending: [], locked: ['locations'] });
  }
});

test('keyed records cannot transfer drafts after another editor replaces a row at the same index', () => {
  const before = baseline({ access: [{ row: 'one', day: 'Monday' }] });
  before.schema = { version: 1, sections: [{ id: 'policy', title: 'Rules', fields: [
    { id: 'access', kind: 'record-list', recordKey: 'row', label: 'Access', columns: [{ id: 'day', label: 'Day' }] },
  ] }] };
  const draft = { access: [{ row: 'one', day: 'Tuesday' }] };
  assert.deepEqual(refreshDraft(before, draft, before).values, draft);
  const fixed = (readOnly: boolean): SourceAdminState => ({ ...before,
    schema: { version: 1, sections: [{ id: 'policy', title: 'Rules', fields: [
      { id: 'access', kind: 'record-list', recordKey: 'row', label: 'Access', fixedRows: true,
        defaultValue: before.values.access, columns: [{ id: 'day', label: 'Day', readOnly }] },
    ] }] } });
  assert.deepEqual(refreshDraft(before, draft, fixed(false)).locked, ['access']);
  assert.deepEqual(refreshDraft(fixed(false), draft, fixed(true)).locked, ['access']);
  assert.deepEqual(refreshDraft(fixed(false), draft, fixed(false)).values, draft);
  for (const row of [{ row: 'one', day: 'Friday' }, { row: 'two', day: 'Monday' }]) {
    const values = { access: [row] };
    assert.deepEqual(refreshDraft(before, draft, { ...before, values }), { values, pending: [], locked: ['access'] });
  }
});

test('ordered action input rows survive refresh only for the same record and column contract', () => {
  const state = (field: string, column: string, key: string): SourceAdminState => ({
    ...baseline({ [field]: [] }, []), actionDraftKeys: { [field]: key },
    schema: { version: 1, sections: [{ id: 'command', title: 'Command', fields: [
      { id: field, kind: 'record-list', label: 'Servers', columns: [{ id: column, label: 'Server', required: true }] },
      { id: 'run', kind: 'danger-action', label: 'Save', confirmMessage: 'Save?' },
    ] }] },
  });
  const before = state('hosts', 'host', 'volume.1');
  assert.deepEqual(checkedActionDraftKeys(before, true), before.actionDraftKeys);
  const draft = { hosts: [{ host: 'new.local' }, { host: 'files.local' }] };
  const renamed = state('servers', 'host', 'volume.1');
  assert.deepEqual(refreshDraft(before, draft, renamed), { values: { servers: draft.hosts }, pending: ['servers'], locked: [] });
  assert.deepEqual(refreshDraft(before, draft, renamed, draft), { values: { servers: [] }, pending: [], locked: [] });
  for (const next of [state('hosts', 'url', 'volume.1'), state('hosts', 'host', 'volume.2')]) {
    assert.deepEqual(refreshDraft(before, draft, next), { values: { hosts: [] }, pending: [], locked: ['hosts'] });
  }
});

test('retains user edits, adopts untouched server fields and never resubmits revoked fields', () => {
  const before = baseline({ a: 'one', b: 'two', c: 'three', d: 'four' });
  const latest = baseline({ a: 'server', b: 'new', c: 'read only', d: 'applied' }, ['a', 'b', 'd']);
  const draft = { a: 'mine', b: 'two', c: 'no longer editable', d: 'mine' };
  const result = refreshDraft(before, draft, latest, { d: 'mine' });
  assert.deepEqual(result.values, { a: 'mine', b: 'new', c: 'read only', d: 'applied' });
  assert.deepEqual(result.pending, ['a']);
  assert.deepEqual(result.locked, ['c']);
  assert.equal(latest.values.a, 'server');
});

test('rebases sandbox submissions by key without rolling back unrelated server changes', () => {
  const before = baseline({ config: '{"title":"old","obsolete":true,"other":1}' });
  before.document = { title: 'Editor', valueField: 'config', html: '', adapterScript: '', origin: 'https://example.test' };
  const latest = baseline({ config: '{"title":"remote","obsolete":true,"other":2,"additional":1}' });
  latest.document = before.document;
  const draft = { config: '{"title":"mine","other":1}' };
  const result = refreshDraft(before, draft, latest);
  assert.deepEqual(JSON.parse(String(result.values.config)), { title: 'mine', other: 2, additional: 1 });
  assert.deepEqual(result.pending, ['config']);
});

test('action drafts follow their owner across reordering and retire after submission or permission loss', () => {
  const before = baseline({ a: 'first', b: 'second', c: 'third', d: 'fourth' }, []);
  before.actionDraftKeys = { a: 'row1', b: 'row2', c: 'row3', d: 'row4' };
  const latest = baseline({ a: 'latest second', b: 'latest first', c: 'another', d: 'locked' }, []);
  latest.actionDraftKeys = { a: 'row2', b: 'row1', c: 'replacement' };
  latest.asymmetricProtectedFields = ['d'];
  const draft = { a: 'mine', b: 'submitted', c: 'deleted', d: 'revoked' };
  const result = refreshDraft(before, draft, latest, { b: 'submitted' });
  assert.deepEqual(result.values, { a: 'latest second', b: 'mine', c: 'another', d: 'locked' });
  assert.deepEqual(result.pending, ['b']);
  assert.deepEqual(result.locked, ['c', 'd']);
});

test('only unambiguous non-secret command inputs can opt in to action drafts', () => {
  const view: SourceAdminState = { schema: { version: 1, sections: [{ id: 'command', title: 'Command', fields: [
    { id: 'first', label: 'First', kind: 'text' }, { id: 'second', label: 'Second', kind: 'number' },
    { id: 'password', label: 'Password', kind: 'secret' }, { id: 'path', label: 'Path', kind: 'directory-picker' },
    { id: 'run', label: 'Apply', kind: 'danger-action', confirmMessage: 'Apply?' },
  ] }] }, values: {}, baselineSnapshot: {}, actionDraftKeys: { first: 'first-key' } };
  assert.deepEqual(checkedActionDraftKeys(view, true), view.actionDraftKeys);
  assert.throws(() => checkedActionDraftKeys(view, false), /response/);
  assert.throws(() => checkedActionDraftKeys({ ...view, editableFields: ['first'] }, true), /response/);
  assert.throws(() => checkedActionDraftKeys({ ...view, asymmetricProtectedFields: ['first'] }, true), /response/);
  for (const id of ['password', 'path', 'run', 'missing', 'second']) {
    assert.throws(() => checkedActionDraftKeys({ ...view, actionDraftKeys: { first: 'one', [id]: 'one' } }, true), /response/);
  }
  for (const id of ['password', 'run', 'missing']) {
    assert.throws(() => checkedActionDraftKeys({ ...view, actionDraftKeys: { [id]: 'one' } }, true), /response/);
  }
});

test('browsed paths follow a reordered action owner without crossing into another row, type or permission', () => {
  const state = (key: string, id: string, kind: 'file-picker' | 'directory-picker' = 'file-picker'): SourceAdminState => ({
    ...baseline({ [id]: '' }, []), actionDraftKeys: { [id]: key },
    schema: { version: 1, sections: [{ id: 'command', title: 'Command', fields: [
      { id, kind, label: 'Path' }, { id: 'run', label: 'Apply', kind: 'danger-action', confirmMessage: 'Apply?' },
    ] }] },
  });
  const before = state('one', 'a'), after = state('one', 'b'), other = state('two', 'a');
  assert.deepEqual(checkedActionDraftKeys(before, true), before.actionDraftKeys);
  assert.equal(pathDraftKey(before, 'a'), pathDraftKey(after, 'b'));
  assert.notEqual(pathDraftKey(before, 'a'), pathDraftKey(other, 'a'));
  assert.notEqual(pathDraftKey(before, 'a'), pathDraftKey({}, 'one'));
  const pending = { a: '/TV/one' };
  assert.deepEqual(refreshDraft(before, pending, after).values, { b: '/TV/one' });
  assert.deepEqual(refreshDraft(before, pending, after, pending).values, { b: '' });
  for (const changed of [other, state('one', 'b', 'directory-picker'), { ...after, asymmetricProtectedFields: ['b'] }]) {
    assert.deepEqual(refreshDraft(before, pending, changed).locked, ['a']);
  }
  const fixed = state('one', 'a');
  const preset = { ...fixed.schema.sections[0]!.fields[0]!, options: [{ label: 'Path', value: '/TV/one' }] };
  const schema = { ...fixed.schema, sections: [{ ...fixed.schema.sections[0]!, fields: [preset, fixed.schema.sections[0]!.fields[1]!] }] };
  assert.throws(() => checkedActionDraftKeys({ ...fixed, schema }, true), /response/);
});
