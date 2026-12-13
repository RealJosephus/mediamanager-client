import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceAdminState } from '../../packages/plugin-sdk/src/index.ts';
import { refreshDraft } from '../../packages/app-state/src/admin-draft.ts';

function baseline(values: Record<string, unknown>, editableFields = Object.keys(values)): SourceAdminState {
  return { schema: { version: 1, sections: [{ id: 'group', title: 'Settings',
    fields: Object.keys(values).map(id => ({ id, label: id, kind: 'text' })) }] },
    values, editableFields, baselineSnapshot: {} };
}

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
