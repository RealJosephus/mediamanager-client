import type { SourceAdminState } from '@mediamanager/plugin-sdk';

type Baseline = Pick<SourceAdminState, 'schema' | 'editableFields' | 'values' | 'document' | 'asymmetricProtectedFields' | 'actionDraftKeys'>;
type Values = Readonly<Record<string, unknown>>;

// TV may call the host in process. Detach the declarative data at each
// boundary just as a worker would, without serializing large file strings
// or dropping optional fields whose value is explicitly undefined.
export function copyAdminData<T>(value: T): T {
  const active = new Set<object>();
  const copy = (item: unknown): unknown => {
    if (item === null || typeof item !== 'object') return item;
    if (active.has(item)) throw Error('response');
    active.add(item);
    const result = Array.isArray(item) ? item.map(copy)
      : Object.fromEntries(Object.entries(item).map(([key, child]) => [key, copy(child)]));
    active.delete(item);
    return result;
  };
  return copy(value) as T;
}

export function checkedActionDraftKeys(state: Baseline, canPerformActions: boolean) {
  const keys = state.actionDraftKeys;
  if (keys === undefined) return;
  if (!canPerformActions || !keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error('response');
  const allowed = new Set(state.schema.sections.flatMap(section =>
    section.fields.some(field => field.kind === 'danger-action')
      ? section.fields.filter(field => (['switch', 'number', 'text', 'select', 'multiselect', 'record-list'].includes(field.kind)
        || !field.options?.length && (field.kind === 'directory-picker' || field.kind === 'file-picker'))
        && !state.editableFields?.includes(field.id) && !state.asymmetricProtectedFields?.includes(field.id)).map(field => field.id)
      : []));
  const unique = new Set<string>();
  for (const [id, key] of Object.entries(keys)) {
    if (!allowed.has(id) || typeof key !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key) || unique.has(key)) {
      throw new Error('response');
    }
    unique.add(key);
  }
  return Object.fromEntries(Object.entries(keys));
}

export function different(left: unknown, right: unknown) {
  return JSON.stringify(left) !== JSON.stringify(right);
}

// A refreshed form can identify another destination even when the fields
// have the same IDs. Never carry submitted credentials to that destination.
export function resetSubmittedSecrets(view: Baseline, draft: Values, submitted: Values) {
  const reset = view.schema.sections.flatMap(section => section.fields.filter(field =>
    field.kind === 'secret' && Object.hasOwn(submitted, field.id)).map(field => [field.id, view.values[field.id]]));
  return reset.length ? { ...draft, ...Object.fromEntries(reset) } : draft;
}

// An action's display index can be reassigned to a different record after a refresh.
// Only retain the traversal for the same owner. Grants stay with the original revision.
export function pathDraftKey(view: Pick<Baseline, 'actionDraftKeys'>, id: string) {
  const keys = view.actionDraftKeys;
  return keys && Object.hasOwn(keys, id) ? 'action/' + keys[id] : 'field/' + id;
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

function draftFieldTypes(state: Baseline) {
  return new Map(state.schema.sections.flatMap(section => section.fields.map(field => {
    // Opaque keys are scoped to the rows reviewed by this user. An external
    // replacement must not retarget an edit to the new record at that index.
    const type = field.kind === 'record-list' ? JSON.stringify([field.kind, field.recordKey, !!field.fixedRows,
      field.recordKey && state.values[field.id], field.columns?.map(column => [
      column.id, !!column.required, !!column.readOnly, column.options?.map(option => [option.value, !!option.disabled]),
    ])]) : field.ordered ? JSON.stringify([field.kind, 'ordered',
      field.options?.map(option => [option.value, !!option.disabled])]) : field.kind;
    return [field.id, type] as const;
  })));
}

export function refreshDraft(before: Baseline, draft: Values, latest: Baseline, saved: Values = {}) {
  const values = { ...latest.values };
  const pending: string[] = [], locked: string[] = [];
  const previous = draftFieldTypes(before), fields = draftFieldTypes(latest);
  const actions = new Map(Object.entries(latest.actionDraftKeys ?? {}).map(([id, key]) => [key, id]));
  for (const [id, key] of Object.entries(before.actionDraftKeys ?? {})) {
    if (Object.hasOwn(saved, id) || !different(before.values[id], draft[id])) continue;
    const target = actions.get(key);
    if (!target || !previous.has(id) || previous.get(id) !== fields.get(target) || latest.asymmetricProtectedFields?.includes(target)) {
      locked.push(id);
      continue;
    }
    if (different(draft[id], latest.values[target])) {
      values[target] = draft[id];
      pending.push(target);
    }
  }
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
