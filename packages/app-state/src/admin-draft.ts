import type { SourceAdminState } from '@mediamanager/plugin-sdk';

type Baseline = Pick<SourceAdminState, 'schema' | 'editableFields' | 'values' | 'document' | 'asymmetricProtectedFields'>;
type Values = Readonly<Record<string, unknown>>;

export function different(left: unknown, right: unknown) {
  return JSON.stringify(left) !== JSON.stringify(right);
}

// Embedded documents are sent as complete records. Reapply only the keys the editor actually changed.
function rebaseDocument(before: unknown, draft: unknown, latest: unknown) {
  const values = [before, draft, latest].map(value => JSON.parse(String(value)) as Record<string, unknown>);
  if (values.some(value => !value || typeof value !== 'object' || Array.isArray(value))) throw new Error('invalid-setting');
  const [base, mine, remote] = values as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
  const merged = new Map(Object.entries(remote));
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine)])) {
    if (!different(base[key], mine[key])) continue;
    if (Object.hasOwn(mine, key)) merged.set(key, mine[key]);
    else merged.delete(key);
  }
  return JSON.stringify(Object.fromEntries(merged));
}

export function refreshDraft(before: Baseline, draft: Values, latest: Baseline, saved: Values = {}) {
  const values = { ...latest.values };
  const pending: string[] = [], locked: string[] = [];
  const previous = new Map(before.schema.sections.flatMap(section => section.fields.map(field => [field.id, field.kind] as const)));
  const fields = new Map(latest.schema.sections.flatMap(section => section.fields.map(field => [field.id, field.kind] as const)));
  for (const id of before.editableFields ?? []) {
    if (Object.hasOwn(saved, id) || !different(before.values[id], draft[id])) continue;
    if (!latest.editableFields?.includes(id) || latest.asymmetricProtectedFields?.includes(id) ||
        !fields.has(id) || previous.get(id) !== fields.get(id)) {
      locked.push(id);
      continue;
    }
    const value = before.document?.valueField === id
      ? rebaseDocument(before.values[id], draft[id], latest.values[id]) : draft[id];
    if (!different(value, latest.values[id])) continue;
    values[id] = value;
    pending.push(id);
  }
  return { values, pending, locked };
}
