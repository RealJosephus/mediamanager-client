// @ts-check
import { isUiFieldEnabled, isUiFieldVisible } from '../../plugin-sdk/src/ui-values.ts';
import { display, json, record, rows } from '../media-browser-values.mjs';
import { action } from '../media-browser-controls.mjs';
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

/** @param {Wire} root @param {boolean} child */
function refreshFields(root, child) {
  const refresh = /** @type {Set<string>} */ (new Set()), locked = /** @type {Set<string>} */ (new Set());
  for (const action of rows(root.PostbackActions ?? [], 512)) {
    const key = action.TargetEditorId;
    if (typeof key !== 'string' || (child ? key !== 'Tonemap' : !filterId.test(key))) continue;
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

/** A refresh replaces the current form in place, even for an open child.
 * @param {Context} context @param {unknown} answer @param {boolean} separate @param {boolean} [updating] */
async function stage(context, answer, separate, updating = false) {
  if (!record(answer) || answer.IsSeparateForm !== (separate && !updating) || !record(answer.Form) ||
      !record(answer.Form.EditorRoot) || typeof answer.Form.TypeName !== 'string' || !answer.Form.TypeName) throw invalid();
  const container = answer.Form;
  if (!separate && container.TypeName !== 'ImageExtractionToneMappingUI') throw invalid();
  const root = answer.Form.EditorRoot;
  const refresh = refreshFields(root, separate);
  const paid = needsPremiere(container);
  const premiere = paid && await hardwareAccess({ HardwareAccelerationRequiresPremiere: true }, context.get);
  const form = translateEditor(container, true, premiere, false, context.tr, refresh);
  for (const item of rows(root.EditorItems)) {
    if (typeof item.Id !== 'string' || item.DescriptionSourceId !== item.Id + 'Description') continue;
    const field = form.fields.find(entry => entry.id === item.Id);
    const description = display(form.object[item.Id + 'Description']);
    if (field && description) field.description = description;
  }
  for (const field of form.fields) {
    if (field.kind === 'directory-picker' || field.kind === 'file-picker') form.editable.delete(field.id);
  }
  const filters = separate ? /** @type {Map<string, string>} */ (new Map()) : filterLinks(root, form, premiere);
  const restricted = paid && !premiere;
  const defaults = record(container.DefaultObject) ? container.DefaultObject : undefined;
  const reset = answer.ShowResetToDefaults === true && !restricted && form.editable.size > 0 &&
    (!separate || !!defaults) && [...refresh].every(key => form.editable.has(key));
  return { form, refresh, filters, type: container.TypeName, title: display(answer.Caption, display(root.DisplayName)),
    restricted, reset, defaults };
}

/** @typedef {Awaited<ReturnType<typeof stage>>} Stage */
/** @param {Context} context @param {Stage} current @returns {State} */
function stateFor({ tr }, current) {
  const { form, restricted, title } = current;
  const fields = [...form.fields];
  if (restricted) fields.unshift({ id: '@premiere', kind: 'status-card', label: 'Emby Premiere',
    description: tr('Settings marked by the server require an active Premiere subscription.') });
  if (!fields.length) throw Error('unsupported');
  const sections = [{ id: 'tone', title: title || tr('Image tone mapping'), fields }];
  if (current.reset) sections.push({ id: 'reset', title: tr('Server commands'), fields: [
    action('@defaults', tr('Restore tone mapping defaults'), tr('Reset these tone mapping settings and save them on the server?')),
  ] });
  return { schema: { version: 1, sections },
    values: form.values, editableFields: [...form.editable], baselineSnapshot: {} };
}

/** @param {Context} context */
async function read(context) {
  await context.verify();
  const response = await context.request(path, { cache: 'no-store' });
  const tag = response.headers.get('etag');
  return { ...await stage(context, await json(response), false), tag };
}

/** @param {Context} context @param {Wire} parent @param {string} command @param {string} [item]
 * @param {{selection:string; id:string; parameters:Wire}} [child] */
async function postback(context, parent, command, item, child) {
  const query = new URLSearchParams({ CommandId: command, IsSubForm: String(!!child) });
  if (child) { query.set('Selection', child.selection); query.set('FilterId', child.id); }
  if (item) { query.set('ItemId', item); query.set('Data', item); }
  return json(await context.request(path + '/Command?' + query, {
    method: 'POST', body: JSON.stringify({ Parent: parent, Parameters: child?.parameters ?? null }),
  }));
}

/** @param {EditForm} current @param {Readonly<Wire>} changes */
function confirm(current, changes) {
  if (Object.entries(changes).some(([id, value]) => JSON.stringify(current.values[id]) !== JSON.stringify(value))) throw changed();
}

/** @param {Stage} original @param {Stage} latest */
function checkReset(original, latest) {
  if (!original.reset || !latest.reset) throw forbidden();
  if (original.type !== latest.type || JSON.stringify(original.form.object) !== JSON.stringify(latest.form.object) ||
      JSON.stringify(original.defaults) !== JSON.stringify(latest.defaults)) throw changed();
}

/** @param {Stage} current */
function disclosedSettings(current) {
  return Object.fromEntries([...current.form.editable].map(id => [id, current.form.values[id]]));
}

/** @param {Context} context @param {Wire} parent @param {string | null} tag */
async function commit(context, parent, tag) {
  const headers = tag && !tag.startsWith('W/') ? { 'If-Match': tag } : undefined;
  const response = await context.request(path, { method: 'POST', headers, body: JSON.stringify(parent) });
  await response.body?.cancel();
}

/** @param {Context} context @param {Stage} parent @param {string} key @returns {Promise<Editor>} */
async function parameters(context, parent, key) {
  const filter = parent.form.values[key];
  if (!parent.filters.has(key) || typeof filter !== 'string' || !filter) throw forbidden();
  const selected = filter;
  async function load() {
    const current = await read(context);
    if (!current.filters.has(key) || current.form.values[key] !== selected) throw changed();
    const answer = await postback(context, current.form.object, 'FilterOptionsCommand', key);
    if (!record(answer) || answer.Selection !== key || answer.FilterId !== selected) throw changed();
    return { current, sub: await stage(context, answer, true), selection: key, id: selected };
  }
  let original = await load();
  /** @type {Stage | undefined} */
  let preview;
  /** @param {Stage} form */
  function canPreview(form) {
    return form.refresh.has('Tonemap') && enabled(form.form, 'Tonemap') &&
      form.form.fields.some(item => item.id === 'Tonemap' && item.kind === 'select');
  }
  function render() {
    const form = preview ?? original.sub;
    return { ...stateFor(context, preview ? { ...form, reset: false } : form),
      ...(canPreview(form) && { previewFields: ['Tonemap'] }) };
  }
  /** @param {typeof original} current @param {Wire} values @param {string} [value] */
  async function refresh(current, values, value) {
    const answer = await postback(context, current.current.form.object, 'RefreshCommand', value,
      { selection: current.selection, id: current.id, parameters: values });
    if (!record(answer) || answer.Selection !== current.selection || answer.FilterId !== current.id) throw changed();
    const refreshed = await stage(context, answer, true, true);
    if (refreshed.type !== current.sub.type) throw changed();
    return refreshed;
  }
  /** Recreate a preview from a fresh parent even at save time. No response
   * from a previous command is ever written over a newer server document.
   * @param {typeof original} current @param {string} value */
  async function simulate(current, value) {
    if (!canPreview(original.sub)) throw forbidden();
    if (!canPreview(current.sub) || original.sub.type !== current.sub.type) throw changed();
    confirm(current.sub.form, disclosedSettings(original.sub));
    const selected = { Tonemap: value };
    applyEdits(original.sub.form, current.sub.form, selected);
    if (original.sub.form.values.Tonemap === value) return;
    const updated = await refresh(current, current.sub.form.object, value);
    if (!canPreview(updated)) throw changed();
    confirm(updated.form, selected);
    return updated;
  }
  /** @param {typeof original} latest @param {Stage} pending @param {Readonly<Wire>} changes @param {() => void} consume */
  async function commitParameters(latest, pending, changes, consume) {
    const query = new URLSearchParams({ Selection: latest.selection, FilterId: latest.id, IsAccepted: 'true' });
    const draft = { Parent: latest.current.form.object, Parameters: pending.form.object };
    const result = await json(await context.request(path + '/SubOptions?' + query, {
      method: 'POST', body: JSON.stringify(draft),
    }));
    const acknowledged = await stage(context, result, false);
    if (!acknowledged.filters.has(key) || acknowledged.form.values[key] !== selected) throw changed();
    await context.verify();
    consume();
    await commit(context, acknowledged.form.object, latest.current.tag);
    original = await load();
    preview = undefined;
    if (latest.sub.type !== original.sub.type) throw changed();
    confirm(original.sub.form, changes);
  }
  return { state: render(), async preview(selection) {
    if (!record(selection) || Object.keys(selection).length !== 1 || typeof selection.Tonemap !== 'string') throw forbidden();
    const latest = await load();
    preview = await simulate(latest, selection.Tonemap);
    if (!preview) original = latest;
    return render();
  }, async act(id, values, consume) {
    if (preview || id !== '@defaults' || !original.sub.reset || Object.keys(values).length) throw forbidden();
    const latest = await load();
    checkReset(original.sub, latest.sub);
    if (!latest.sub.defaults) throw forbidden();
    const draft = { ...latest.sub.form.object };
    for (const field of latest.sub.form.editable) draft[field] = latest.sub.defaults[field] ?? null;
    const pending = await refresh(latest, draft);
    if (!pending.reset) throw changed();
    await commitParameters(latest, pending, disclosedSettings(pending), consume);
    return { outcome: 'completed', message: context.tr('Tone mapping defaults restored.') };
  }, async save(changes, consume) {
    if (!record(changes)) throw forbidden();
    const latest = await load();
    if (original.id !== latest.id || original.selection !== latest.selection || original.sub.type !== latest.sub.type) throw changed();
    if (preview) {
      if (typeof changes.Tonemap !== 'string' || preview.form.values.Tonemap !== changes.Tonemap) throw changed();
      const pending = await simulate(latest, changes.Tonemap);
      if (!pending) throw changed();
      applyEdits(preview.form, pending.form, changes);
      await commitParameters(latest, pending, changes, consume);
      return render();
    }
    applyEdits(original.sub.form, latest.sub.form, changes);
    if (Object.keys(changes).length) {
      let pending = latest.sub;
      for (const [field, value] of Object.entries(changes)) {
        if (original.sub.refresh.has(field) !== latest.sub.refresh.has(field)) throw changed();
        if (!latest.sub.refresh.has(field)) continue;
        if (typeof value !== 'string' || !enabled(pending.form, field)) throw forbidden();
        pending = await refresh(latest, pending.form.object, value);
        if (!pending.refresh.has(field) || !enabled(pending.form, field)) throw changed();
        confirm(pending.form, changes);
      }
      await commitParameters(latest, pending, changes, consume);
    } else original = latest;
    return render();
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
  return { state: render(), async act(id, values, consume) {
    if (id !== '@defaults' || !original.reset || Object.keys(values).length) throw forbidden();
    const latest = await read(context);
    checkReset(original, latest);
    const reset = await stage(context, await postback(context, latest.form.object, 'ResetCommand'), false);
    if (!reset.reset) throw changed();
    await context.verify();
    consume();
    await commit(context, reset.form.object, latest.tag);
    original = await read(context);
    confirm(original.form, disclosedSettings(reset));
    return { outcome: 'completed', message: context.tr('Tone mapping defaults restored.') };
  }, async save(changes, consume) {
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
