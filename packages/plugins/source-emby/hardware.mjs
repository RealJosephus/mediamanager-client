// @ts-check
import { action } from '../media-browser-controls.mjs';
import { display, json, record, rows } from '../media-browser-values.mjs';
import { hardwareAccess } from './transcoding.mjs';
import { applyEdits, needsPremiere, translateEditor } from './generic-edit.mjs';

/** @typedef {import('./encoder-pages.mjs').Context} Context */
/** @typedef {import('./encoder-pages.mjs').Editor} Editor */
/** @typedef {import('./generic-edit.mjs').WireObject} Wire */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {{ NodeId: string | null; CommandType: string; TargetId: string | null; Data: string | null }} Command */

export const hardwarePage = 'encoder-hardware';
const changed = () => Error('configuration-changed');
const forbidden = () => Error('forbidden');
const invalid = () => Error('invalid-setting');

/** @param {unknown} value */
function identifier(value) {
  if (typeof value !== 'string' || value.length > 1024 || !value.trim() || /[\u0000-\u001f]/.test(value)) throw Error('response');
  return value;
}

/** The graph carries both menu entries and positional connectors. Only
 * commands advertised on a specific node, target and revision are usable.
 * @param {unknown} root */
function index(root) {
  /** @type {Map<string, Wire>} */
  const nodes = new Map();
  /** @param {unknown} value @param {number} depth */
  function visit(value, depth) {
    if (!record(value) || depth > 32 || nodes.size >= 4096) throw Error('response');
    const id = identifier(value.Id);
    if (nodes.has(id)) throw Error('response');
    nodes.set(id, value);
    for (const child of rows(value.Nodes ?? [], 4096)) visit(child, depth + 1);
  }
  visit(root, 0);
  return nodes;
}

/** @param {Wire} graph */
function revision(graph) {
  return JSON.stringify([graph.ConfigRevision, graph.ConfigMode, graph.ConfigName, graph.ConfigSavedOn, graph.HasUnsavedChanges,
    graph.ShowDeviceSelector, graph.BasicSelectedNodeId, graph.BasicModeOptions, graph.Root]);
}

/** @param {unknown} value @returns {Wire} */
function validateGraph(value) {
  if (!record(value) || value.IsInitialized !== true || !record(value.Root) ||
      !['Basic', 'Advanced', 'Expert'].includes(String(value.ConfigMode)) ||
      typeof value.HasUnsavedChanges !== 'boolean' || !Number.isSafeInteger(value.ConfigRevision)) throw Error('response');
  return value;
}

/** @param {Context} context @param {() => Promise<void>} check @param {string} node
 * @param {string} type @param {string} caption @returns {Promise<Editor>} */
async function nodeEditor(context, check, node, type, caption) {
  const { get, request, tr } = context;
  const selection = { NodeId: node, EditorType: type };
  const path = 'Encoding/HwaNodeOptions?' + new URLSearchParams(selection);
  let open = false;
  async function close() {
    if (!open) return;
    open = false;
    const result = await request('Encoding/HwaNodeOptionsCancel', { method: 'POST', body: JSON.stringify(selection) });
    await result.body?.cancel();
  }
  async function read() {
    const result = await get(path);
    open = true;
    try {
      if (!record(result) || !record(result.Form) || !record(result.Form.EditorRoot)) throw Error('response');
      const { Form } = result;
      const paid = needsPremiere(Form);
      const licensed = paid && await hardwareAccess({ HardwareAccelerationRequiresPremiere: true }, get);
      const form = translateEditor(Form, true, licensed, false, tr);
      if (!form.fields.length) throw Error('unsupported');
      // These controls are for individual codec settings. A node may never
      // obtain a free-form server path through the hardware settings page.
      for (const field of form.fields) {
        if (field.kind === 'directory-picker' || field.kind === 'file-picker') form.editable.delete(field.id);
      }
      /** @type {import('../../plugin-sdk/src/index.ts').SourceAdminState} */
      const state = { schema: { version: 1, sections: [
        { id: 'options', title: display(result.Caption, caption), fields: form.fields },
        { id: 'dialog', title: tr('Server commands'), fields: [
          action('cancel', tr('Close server dialog'), tr('Close this dialog without saving?')),
        ] },
      ] }, values: form.values, editableFields: [...form.editable], baselineSnapshot: {} };
      return { form, state, type: Form.TypeName };
    } catch (error) {
      await close();
      throw error;
    }
  }
  await check();
  let original = await read();
  return {
    state: original.state, close,
    async act(id, values, consume) {
      if (id !== 'cancel' || Object.keys(values).length) throw forbidden();
      consume();
      await close();
      return { outcome: 'completed', message: tr('Dialog closed.'), returnToParent: true };
    },
    async save(changes, consume) {
      if (!open || !record(changes)) throw forbidden();
      await check();
      const latest = await read();
      if (latest.type !== original.type) throw changed();
      applyEdits(original.form, latest.form, changes);
      if (Object.keys(changes).length) {
        consume();
        open = false;
        const result = await request(path, { method: 'POST', body: JSON.stringify(latest.form.object) });
        await result.body?.cancel();
        const fresh = await read();
        if (fresh.type !== latest.type || Object.entries(changes).some(([id, value]) =>
          JSON.stringify(fresh.form.values[id]) !== JSON.stringify(value))) {
          await close();
          throw changed();
        }
        original = fresh;
      } else original = latest;
      return original.state;
    },
  };
}

/** @param {Context} context @param {Wire} initial @returns {Promise<Editor>} */
export async function hardwareEditor(context, initial) {
  const { get, verify, request, tr } = context;
  const graph = validateGraph(initial), nodes = index(graph.Root);
  const info = await verify();
  const writable = await hardwareAccess(info, get);
  const basic = graph.ConfigMode === 'Basic';
  const fingerprint = revision(graph);
  async function check() {
    if (!writable || !await hardwareAccess(await verify(), get)) throw forbidden();
    if (revision(validateGraph(await get('Encoding/HwaConfig'))) !== fingerprint) throw changed();
  }
  /** @type {Map<string, string>} */
  const devices = new Map();
  /** @type {Map<string, Command>} */
  const commands = new Map();
  /** @type {Wire} */
  const values = { mode: display(graph.ModeLegend, String(graph.ConfigMode)) };
  /** @type {Field[]} */
  const overview = [{ id: 'mode', kind: 'status-card', label: tr('Hardware acceleration') }];
  /** @type {Section[]} */
  const sections = [{ id: 'hardware', title: tr('Hardware acceleration'), fields: overview }];
  if (graph.ShowSavedConfigInfo === true) {
    overview.push({ id: 'configuration', kind: 'status-card', label: tr('Saved configuration') });
    values.configuration = [display(graph.ConfigName), '#' + String(graph.ConfigRevision),
      display(graph.ConfigSavedOn)?.startsWith('0001-') ? '' : display(graph.ConfigSavedOn)].filter(Boolean).join(' · ');
  }
  if (!writable && info.HardwareAccelerationRequiresPremiere === true) {
    overview.push({ id: 'subscription', kind: 'status-card', label: 'Emby Premiere',
      description: tr('Settings marked by the server require an active Premiere subscription.') });
  }
  if (basic && graph.ShowDeviceSelector === true) {
    const seen = new Set();
    const options = rows(graph.BasicModeOptions, 1024).map((entry, i) => {
      const id = identifier(entry.NodeId), value = 'choice.' + i;
      const label = display(entry.Text);
      if (!label || seen.has(id)) throw Error('response');
      seen.add(id);
      devices.set(value, id);
      return { value, label };
    });
    const selected = options.find(option => devices.get(option.value) === graph.BasicSelectedNodeId);
    if (!selected) throw Error('response');
    if (writable) {
      values.device = selected.value;
      sections.push({ id: 'selection', title: tr('Acceleration device'), fields: [
        { id: 'device', kind: 'select', label: tr('Acceleration device'), required: true, options },
        action('choose', tr('Update device selection'), tr('Update the server draft without saving it?')),
      ] });
    } else {
      overview.push({ id: 'currentDevice', kind: 'status-card', label: tr('Acceleration device') });
      values.currentDevice = selected.label;
    }
  }
  if (graph.HasUnsavedChanges) {
    overview.push({ id: 'pending', kind: 'status-card', label: tr('Unsaved hardware changes') });
    if (writable) {
      /** @type {Field[]} */
      const fields = [];
      if (!basic) {
        fields.push({ id: 'name', kind: 'text', label: tr('Configuration name') });
        values.name = display(graph.ConfigName);
      }
      fields.push(action('save', tr('Save hardware configuration'), tr('Save all pending hardware changes on this server?')));
      sections.push({ id: 'saveSettings', title: tr('Save hardware configuration'), fields });
      overview.push(action('discard', tr('Discard hardware changes'), tr('Discard all pending hardware changes on this server?')));
    }
  }
  /** @type {{ value: string; label: string }[]} */
  const pages = [];
  let ordinal = 0;
  for (const [nodeId, node] of nodes) {
    const title = [display(node.PrimaryText), display(node.SecondaryText)].filter((value, i, all) => value && all.indexOf(value) === i).join(' · ');
    const entryId = 'node.' + ++ordinal;
    /** @type {Field[]} */
    const fields = [];
    if (title) {
      fields.push({ id: entryId, kind: 'status-card', label: title });
      values[entryId] = [display(node.State), display(node.StateReason), display(node.ConditionsSummary)].filter(Boolean).join(' · ');
    }
    const label = title || display(node.NodeType, tr('Hardware acceleration'));
    /** @param {string} caption @param {Command} payload @param {unknown} [prompt] */
    function add(caption, payload, prompt) {
      const id = 'command.' + commands.size;
      commands.set(id, payload);
      fields.push(action(id, caption, display(prompt, tr('Apply {command} to {name}?', { command: caption, name: label }))));
    }
    if (writable && !basic && node.IsFocusable !== false) for (const command of rows(node.Commands ?? [], 256)) {
      if (command.IsEnabled === false || command.IsVisible === false) continue;
      const type = identifier(command.CommandType);
      const caption = display(command.Caption, type);
      if (type === 'Move') {
        if (!record(node.CanMove)) continue;
        for (const [direction, arrow] of Object.entries({ Up: '↑', Down: '↓', Left: '←', Right: '→' })) {
          const target = node.CanMove[direction];
          if (typeof target === 'string' && target !== nodeId && nodes.has(target)) {
            add(caption + ' ' + arrow, { NodeId: nodeId, TargetId: target, CommandType: type, Data: null });
          }
        }
      } else if (type === 'Insert') {
        const target = identifier(node.InsertAt);
        for (const choice of rows(nodes.get(target)?.InsertCommands ?? [], 256)) {
          if (choice.IsEnabled === false || choice.IsVisible === false) continue;
          const name = display(choice.Caption);
          if (!name) continue;
          add(caption + ' · ' + name, { NodeId: null, CommandType: identifier(choice.CommandType), TargetId: target,
            Data: choice.CommandData == null || choice.CommandData === '' ? null : identifier(choice.CommandData) }, choice.ConfirmationPrompt);
        }
      } else if (command.OpensForm === true) {
        const value = context.child(() => nodeEditor(context, check, nodeId, type, caption));
        pages.push({ value, label: label + ' · ' + caption });
      } else {
        add(caption, { NodeId: nodeId, CommandType: type, TargetId: null, Data: null }, command.ConfirmationPrompt);
      }
    }
    if (fields.length) sections.push({ id: 'hardware.' + ordinal, title: label, fields });
  }
  const offered = new Set(sections.flatMap(section => section.fields.filter(field => field.kind === 'danger-action').map(field => field.id)));
  return {
    state: { schema: { version: 1, sections }, values, pages, editableFields: [], baselineSnapshot: {} },
    async act(id, input, consume) {
      if (!offered.has(id) || !record(input)) throw forbidden();
      const names = Object.keys(input), command = commands.get(id);
      if (names.some(key => id === 'choose' ? key !== 'device' : id !== 'save' || basic || key !== 'name')) throw forbidden();
      const target = typeof input.device === 'string' ? devices.get(input.device) : undefined;
      if (id === 'choose' && !target) throw invalid();
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (input.name != null && (typeof input.name !== 'string' || /[\u0000-\u001f]/.test(name))) throw invalid();
      await check();
      if (id === 'save' && !basic && await get('Encoding/HwaConfigHasChanges') !== true) throw changed();
      const route = id === 'choose' ? 'HwaBasicDevice' : id === 'save' ? 'HwaConfigSave' :
        id === 'discard' ? 'HwaConfigDiscardChanges' : 'HwaConfigCommand';
      const body = command ?? (id === 'choose' ? { NodeId: target } : id === 'save' ? { Name: name || null } : undefined);
      consume();
      const reply = await json(await request('Encoding/' + route, { method: 'POST', ...(body && { body: JSON.stringify(body) }) }));
      if (id === 'save' && (!record(reply) || reply.WasSaved !== true)) throw changed();
      const returned = validateGraph(id === 'save' && record(reply) ? reply.GraphView : reply);
      const actual = validateGraph(await get('Encoding/HwaConfig'));
      if (revision(returned) !== revision(actual) || (id === 'choose' && actual.BasicSelectedNodeId !== target) ||
          ((id === 'save' || id === 'discard') && actual.HasUnsavedChanges)) throw changed();
      return { outcome: 'completed', message: tr('Hardware configuration updated.') };
    },
  };
}
