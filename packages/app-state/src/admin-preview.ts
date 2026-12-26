import { fieldValueError, isUiFieldEnabled, isUiFieldVisible, type SourceAdminState } from '@mediamanager/plugin-sdk';

type Inputs = Readonly<Record<string, unknown>>;
type Form = Pick<SourceAdminState, 'schema' | 'values' | 'previewFields' | 'editableFields'>;

export interface AdminPreview {
  section: string;
  saved: Inputs;
  selected: Inputs;
}

// Only discrete, public editor choices may cause automatic network traffic.
// Never forward an action argument, credential, free-form input or file.
export function previewSelection(form: Form, selection: Inputs) {
  const keys = form.previewFields;
  if (!keys?.length || !selection || typeof selection !== 'object' || Array.isArray(selection) ||
      Object.keys(selection).length !== keys.length) throw Error('forbidden');
  const fields = form.schema.sections.flatMap(section => section.fields);
  const values = { ...form.values, ...selection };
  for (const id of keys) {
    const field = fields.find(entry => entry.id === id);
    if (!field || !Object.hasOwn(selection, id) || !form.editableFields?.includes(id) ||
        (field.kind !== 'select' && field.kind !== 'switch') ||
        !isUiFieldVisible(field, values) || !isUiFieldEnabled(field, values)) throw Error('forbidden');
    if ((field.kind === 'switch' ? typeof selection[id] !== 'boolean' : typeof selection[id] !== 'string') ||
        fieldValueError(field, selection[id])) throw Error('invalid-setting');
  }
  return Object.fromEntries(keys.map(id => [id, selection[id]]));
}

/** The returned form describes the staged controls. Keep the saved switch
 * and select values separate for review, undo and the final atomic write. */
export function bindPreview(form: Form, allowed: boolean, previous?: AdminPreview): AdminPreview | undefined {
  const keys = form.previewFields;
  if (keys === undefined && !previous) return;
  if (!allowed || !Array.isArray(keys) || !keys.length || keys.some(id => typeof id !== 'string') ||
      new Set(keys).size !== keys.length) throw Error('response');
  const sections = form.schema.sections.filter(section => section.fields.some(field => form.editableFields?.includes(field.id)));
  const section = sections[0]?.id;
  if (!section || sections.length !== 1) throw Error('response');
  const selected = Object.fromEntries(keys.map(id => [id, form.values[id]]));
  try { previewSelection(form, selected); } catch { throw Error('response'); }
  if (previous && (previous.section !== section || Object.keys(previous.selected).length !== keys.length ||
      keys.some(id => previous.selected[id] !== selected[id]))) throw Error('configuration-changed');
  return { section, selected, saved: previous?.saved ?? selected };
}

export function previewActive(preview?: AdminPreview) {
  return !!preview && Object.keys(preview.selected).some(key => preview.selected[key] !== preview.saved[key]);
}
