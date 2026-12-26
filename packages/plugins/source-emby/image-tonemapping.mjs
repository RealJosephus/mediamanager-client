// @ts-check
import { isUiFieldEnabled, isUiFieldVisible } from '../../plugin-sdk/src/ui-values.ts';
import { display, json, record, rows } from '../media-browser-values.mjs';
import { applyEdits, needsPremiere, translateEditor } from './generic-edit.mjs';
import { hardwareAccess } from './transcoding.mjs';

/** @typedef {import('./encoder-pages.mjs').Context} Context */
/** @typedef {import('./encoder-pages.mjs').Editor} Editor */
/** @typedef {import('./generic-edit.mjs').WireObject} Wire */
/** @typedef {import('./generic-edit.mjs').EditForm} EditForm */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceAdminState} State */

export const imagePage = 'encoder-images';
const path = 'Encoding/ImageExtractionToneMapParameters';
const invalid = () => Error('response');
const changed = () => Error('configuration-changed');
const forbidden = () => Error('forbidden');
const filterId = /^(?:Hdr10|Hdr10Plus|Dovi|Hlg)ToneMappingFilter$/;

/** @param {Wire} root */
function refreshFields(root) {
  const refresh = /** @type {Set<string>} */ (new Set()), locked = /** @type {Set<string>} */ (new Set());
  for (const action of rows(root.PostbackActions ?? [], 512)) {
    const key = action.TargetEditorId;
    if (typeof key !== 'string' || !filterId.test(key)) continue;
    if (action.PostbackCommandId !== 'RefreshCommand' || action.CommandParameterPropertyId !== key || refresh.has(key)) {
      locked.add(key);
    } else refresh.add(key);
  }
  for (const key of locked) refresh.delete(key);
  return refresh;
}

/** @param {EditForm} form @param {string} id */
function enabled(form, id) {
  const field = form.fields.find(item => item.id === id);
  return field && form.editable.has(id) && isUiFieldVisible(field, form.values) && isUiFieldEnabled(field, form.values);
}

/** @param {Wire} root @param {EditForm} form @param {boolean} premiere */
function filterLinks(root, form, premiere) {
  /** @type {Map<string, string>} */
  const links = new Map();
  for (const field of rows(root.EditorItems)) {
    const key = field.Id;
    if (typeof key !== 'string' || !filterId.test(key) || !enabled(form, key) || !form.values[key]) continue;
    for (const button of rows(field.ExtensionButtons ?? [], 128)) {
      if (button.Id !== key + 'Options' || button.EditorType !== 'ButtonItem' || button.IsReadOnly === true ||
          button.IsVisible === false || button.IsEnabled === false || button.FeatureRequiresPremiere === true && !premiere) continue;
      /** @type {unknown} */
      const data = form.object[button.Id];
      if (!record(data) || data.Data1 !== 'FilterOptionsCommand' || data.CommandId !== data.Data1 ||
          data.Data2 !== key || data.IsEnabled !== true || data.IsVisible !== true) continue;
      const conditions = rows(root.PropertyConditions ?? [], 512).filter(rule => rule.AffectedPropertyId === button.Id);
      if (!conditions.every(rule => (rule.ConditionType === 'Enabled' || rule.ConditionType === 'Visible') &&
          rule.SimpleCondition === 'IsTrue' && typeof rule.TargetPropertyId === 'string' &&
          Object.hasOwn(form.object, rule.TargetPropertyId) && form.object[rule.TargetPropertyId] === true)) continue;
      links.set(key, display(field.DisplayName, key));
    }
  }
  return links;
}

/** @param {Context} context @param {unknown} answer @param {boolean} separate */
async function stage(context, answer, separate) {
  if (!record(answer) || answer.IsSeparateForm !== separate || !record(answer.Form) || !record(answer.Form.EditorRoot)) throw invalid();
  const container = answer.Form;
  if (!separate && container.TypeName !== 'ImageExtractionToneMappingUI') throw invalid();
  const root = answer.Form.EditorRoot;
  const refresh = separate ? /** @type {Set<string>} */ (new Set()) : refreshFields(root);
  const paid = needsPremiere(container);
  const premiere = paid && await hardwareAccess({ HardwareAccelerationRequiresPremiere: true }, context.get);
  const form = translateEditor(container, true, premiere, false, context.tr, refresh);
  for (const field of form.fields) {
    if (field.kind === 'directory-picker' || field.kind === 'file-picker') form.editable.delete(field.id);
  }
  const filters = separate ? /** @type {Map<string, string>} */ (new Map()) : filterLinks(root, form, premiere);
  return { form, refresh, filters, type: container.TypeName, title: display(answer.Caption, display(root.DisplayName)),
    restricted: paid && !premiere };
}

/** @typedef {Awaited<ReturnType<typeof stage>>} Stage */
/** @param {Context} context @param {Stage} current @returns {State} */
function stateFor({ tr }, current) {
  const { form, restricted, title } = current;
  const fields = [...form.fields];
  if (restricted) fields.unshift({ id: '@premiere', kind: 'status-card', label: 'Emby Premiere',
    description: tr('Settings marked by the server require an active Premiere subscription.') });
  if (!fields.length) throw Error('unsupported');
  return { schema: { version: 1, sections: [{ id: 'tone', title: title || tr('Image tone mapping'), fields }] },
    values: form.values, editableFields: [...form.editable], baselineSnapshot: {} };
}

/** @param {Context} context */
async function read(context) {
  await context.verify();
  const response = await context.request(path, { cache: 'no-store' });
  const tag = response.headers.get('etag');
  return { ...await stage(context, await json(response), false), tag };
}

/** @param {Context} context @param {Wire} parent @param {string} command @param {string} item */
async function postback(context, parent, command, item) {
  const query = new URLSearchParams({ CommandId: command, IsSubForm: 'false' });
  if (item) { query.set('ItemId', item); query.set('Data', item); }
  return json(await context.request(path + '/Command?' + query, {
    method: 'POST', body: JSON.stringify({ Parent: parent, Parameters: null }),
  }));
}

/** @param {EditForm} current @param {Readonly<Wire>} changes */
function confirm(current, changes) {
  if (Object.entries(changes).some(([id, value]) => JSON.stringify(current.values[id]) !== JSON.stringify(value))) throw changed();
}

/** @param {Context} context @param {Wire} parent @param {string | null} tag */
async function commit(context, parent, tag) {
  const headers = tag && !tag.startsWith('W/') ? { 'If-Match': tag } : undefined;
  const response = await context.request(path, { method: 'POST', headers, body: JSON.stringify(parent) });
  await response.body?.cancel();
}

/** @param {Context} context @param {Stage} parent @param {string} key @returns {Promise<Editor>} */
async function parameters(context, parent, key) {
  const selected = parent.form.values[key];
  if (!parent.filters.has(key) || !selected || typeof selected !== 'string') throw forbidden();
  async function load() {
    const current = await read(context);
    if (!current.filters.has(key) || current.form.values[key] !== selected) throw changed();
    const answer = await postback(context, current.form.object, 'FilterOptionsCommand', key);
    if (!record(answer) || typeof answer.Selection !== 'string' || typeof answer.FilterId !== 'string' ||
        !answer.Selection || !answer.FilterId) throw invalid();
    return { current, sub: await stage(context, answer, true), selection: answer.Selection, id: answer.FilterId };
  }
  let original = await load();
  return { state: stateFor(context, original.sub), async save(changes, consume) {
    if (!record(changes)) throw forbidden();
    const latest = await load();
    if (original.id !== latest.id || original.selection !== latest.selection || original.sub.type !== latest.sub.type) throw changed();
    applyEdits(original.sub.form, latest.sub.form, changes);
    if (Object.keys(changes).length) {
      const query = new URLSearchParams({ Selection: latest.selection, FilterId: latest.id, IsAccepted: 'true' });
      const draft = { Parent: latest.current.form.object, Parameters: latest.sub.form.object };
      const result = await json(await context.request(path + '/SubOptions?' + query, {
        method: 'POST', body: JSON.stringify(draft),
      }));
      const acknowledged = await stage(context, result, false);
      if (!acknowledged.filters.has(key) || acknowledged.form.values[key] !== selected) throw changed();
      await context.verify();
      consume();
      await commit(context, acknowledged.form.object, latest.current.tag);
      original = await load();
      if (latest.id !== original.id || latest.selection !== original.selection || latest.sub.type !== original.sub.type) throw changed();
      confirm(original.sub.form, changes);
    } else original = latest;
    return stateFor(context, original.sub);
  } };
}

/** @param {Context} context @returns {Promise<Editor>} */
export async function imageEditor(context) {
  let original = await read(context);
  function render() {
    const current = original;
    const pages = Array.from(current.filters, ([key, name]) => ({
      value: context.child(() => parameters(context, current, key)),
      label: context.tr('{name} settings', { name }),
    }));
    return { ...stateFor(context, current), pages };
  }
  return { state: render(), async save(changes, consume) {
    if (!record(changes)) throw forbidden();
    const latest = await read(context);
    applyEdits(original.form, latest.form, changes);
    const updates = Object.keys(changes);
    if (!updates.length) { original = latest; return render(); }
    let pending = latest.form;
    // Emby refreshes dependent settings on the unsaved parent. Submit only
    // the object acknowledged by the last refresh, never a partial patch.
    for (const id of updates) {
      if (latest.refresh.has(id) !== original.refresh.has(id)) throw changed();
      if (!latest.refresh.has(id)) continue;
      const value = changes[id];
      if (typeof value !== 'string' || !enabled(pending, id)) throw forbidden();
      const refreshed = await stage(context, await postback(context, pending.object, 'RefreshCommand', value), false);
      if (!refreshed.refresh.has(id) || !enabled(refreshed.form, id)) throw changed();
      pending = refreshed.form;
      confirm(pending, changes);
    }
    await context.verify();
    consume();
    await commit(context, pending.object, latest.tag);
    original = await read(context);
    confirm(original.form, changes);
    return render();
  } };
}
