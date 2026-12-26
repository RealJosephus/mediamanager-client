// @ts-check
import { fieldValueIssue, isRecordList } from '../../plugin-sdk/src/ui-values.ts';
import { atLeast } from '../presentation.mjs';
import { display, record, rows } from './generic-edit.mjs';

/** @typedef {import('../../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('./generic-edit.mjs').WireObject} Wire */
/** @typedef {import('./generic-edit.mjs').Translate} Translate */
/** @typedef {{ id: string; row: string; name: string; enabled: boolean; priority: number }} Device */
/** @typedef {{ field: Field; devices: Device[]; selection: { row: string; name: string; enabled: string }[] }} Group */
export const videoOptions = 'encoding-video';
const configPath = 'System/Configuration/encoding';

/** @param {unknown} source */
function configuration(source) {
  /** @type {Map<string, { priority: number; enabled: boolean; row: Wire }>} */
  const entries = new Map();
  for (const row of rows(source ?? [])) {
    const { CodecId: id, Priority: priority = 0, IsEnabled: enabled = false } = row;
    if (typeof id !== 'string' || !id || entries.has(id) || typeof priority !== 'number' || !Number.isSafeInteger(priority)
      || typeof enabled !== 'boolean') throw Error('response');
    entries.set(id, { priority, enabled, row });
  }
  return entries;
}

/** @param {unknown} source @param {ReturnType<typeof configuration>} selection @param {Translate} tr */
function inventory(source, selection, tr) {
  const seen = new Set();
  /** @type {Map<string, { direction: string; format: string; devices: Device[] }>} */
  const catalog = new Map();
  for (const entry of rows(source)) {
    if (entry.IsHardwareCodec !== true) continue;
    const { Id: id, Direction: direction } = entry;
    const format = display(entry.MediaTypeName), name = display(entry.Name);
    if (typeof id !== 'string' || !id || seen.has(id) || !name || !format ||
      (direction !== 'Encoder' && direction !== 'Decoder')) throw Error('response');
    seen.add(id);
    const key = direction + '/' + format;
    const group = catalog.get(key) ?? { direction, format, devices: /** @type {Device[]} */ ([]) };
    const selected = selection.get(id);
    group.devices.push({ id, row: 'device.' + seen.size, name,
      enabled: selected?.enabled ?? false, priority: selected?.priority ?? 0 });
    catalog.set(key, group);
  }
  /** @type {Group[]} */
  const groups = [];
  for (const { direction, format, devices } of catalog.values()) {
    devices.sort((a, b) => b.priority - a.priority);
    const selection = devices.map(({ row, name, enabled }) => ({ row, name, enabled: enabled ? 'yes' : 'no' }));
    /** @type {Field} */
    const field = {
      id: 'group.' + groups.length, kind: 'record-list', recordKey: 'row', fixedRows: true,
      visibleWhen: { fieldId: 'mode', equals: 'manual' }, required: true,
      label: direction === 'Decoder' ? tr('{format} decoders', { format }) : tr('{format} encoders', { format }),
      defaultValue: selection, columns: [
        { id: 'name', label: tr('Codec name'), required: true, readOnly: true },
        { id: 'enabled', label: tr('Status'), required: true, options: [
          { value: 'yes', label: tr('Enabled') }, { value: 'no', label: tr('Disabled') },
        ] },
      ],
    };
    groups.push({ field, devices, selection });
  }
  return groups;
}

/** Keep the priority of a toggled device. Web only renumbers the group that moved.
 * @param {Group[]} groups @param {ReturnType<typeof configuration>} stored @param {Readonly<Wire>} changes */
function manualConfiguration(groups, stored, changes) {
  /** @type {Map<string, Wire>} */
  const active = new Map();
  for (const { field, devices, selection } of groups) {
    const input = Object.hasOwn(changes, field.id) ? changes[field.id] : selection;
    if (!isRecordList(input, field.columns, field.recordKey) || fieldValueIssue(field, input)) throw Error('invalid-setting');
    const order = new Map(devices.map(device => [device.row, device]));
    const moved = input.some(({ row }, index) => devices[index]?.row !== row);
    for (const [index, cell] of input.entries()) {
      const device = order.get(String(cell.row));
      if (!device) throw Error('invalid-setting');
      active.set(device.id, { ...stored.get(device.id)?.row, CodecId: device.id,
        IsEnabled: cell.enabled === 'yes', Priority: moved ? 100 - index : device.priority });
    }
  }
  // An unplugged device or an extension's settings must not be erased by editing a visible group.
  return [...active.values(), ...Array.from(stored, ([id, entry]) => active.has(id) ? [] : [entry.row]).flat()];
}

const modes = ['off', 'auto', 'manual'];
/** @param {unknown} width @param {Translate} tr @returns {Field} */
export function resolution(width, tr) {
  if (typeof width !== 'number' || !Number.isSafeInteger(width) || width < 0) throw Error('response');
  const sizes = new Map([[0, tr('No limit')], [3840, '4K'], [1920, '1080p'], [1280, '720p'], [720, '480p']]);
  if (!sizes.has(width)) sizes.set(width, width + ' px');
  return { id: 'maxWidth', label: tr('Maximum transcoding resolution'), kind: 'select', required: true,
    options: Array.from(sizes, ([value, label]) => ({ value: String(value), label })) };
}

/** @param {Wire} info @param {(path: string) => Promise<unknown>} get */
export async function hardwareAccess(info, get) {
  if (info.HardwareAccelerationRequiresPremiere !== true) return info.HardwareAccelerationRequiresPremiere === false;
  try {
    const security = await get('Plugins/SecurityInfo');
    return record(security) && security.IsMBSupporter === true;
  } catch (error) {
    if (!(error instanceof Error && 'status' in error && [404, 405, 500, 501, 503].some(code => code === error.status))) throw error;
    return false;
  }
}
/** @param {(path: string, init?: RequestInit) => Promise<Response>} request
 * @param {(response: Response) => Promise<unknown>} json @param {string} serverId @param {Translate} tr */
export async function readTranscoding(request, json, serverId, tr) {
  /** @param {string} path */
  const get = async path => json(await request(path, { cache: 'no-store' }));
  // Web polls this endpoint during hardware discovery. Bound the wait so a
  // permanently unavailable encoder cannot hold the administrator's queue.
  const initialization = AbortSignal.timeout(20_000);
  for (let attempt = 0; ; attempt++) {
    try { await json(await request('Encoding/ToneMapOptions', { cache: 'no-store', signal: initialization })); break; }
    catch (error) {
      if (initialization.aborted || attempt >= 19 || !(error instanceof Error && 'status' in error && error.status === 503)) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (initialization.aborted) throw error;
    }
  }
  const [info, response, devices, defaults] = await Promise.all([get('System/Info'), request(configPath, { cache: 'no-store' }),
    get('Encoding/CodecInformation/Video'), get('Encoding/CodecConfiguration/Defaults')]);
  const config = await json(response);
  if (!record(info) || info.Id !== serverId) throw Error('unauthorized');
  if (!record(config)) throw Error('response');
  const mode = config.HardwareAccelerationMode ?? 0;
  if (typeof mode !== 'number' || !Number.isInteger(mode) || !modes[mode]) throw Error('response');
  const stored = configuration(config.CodecConfigurations);
  const groups = inventory(devices, mode === 1 ? configuration(defaults) : stored, tr);
  const advertised = typeof info.HardwareAccelerationRequiresPremiere === 'boolean';
  const paid = info.HardwareAccelerationRequiresPremiere === true;
  const writable = await hardwareAccess(info, get);
  /** @type {Field[]} */
  const fields = [];
  /** @type {Wire} */
  const values = {};
  /** @type {string[]} */
  const editableFields = [];
  /** @param {Field} field @param {unknown} value @param {boolean} [editable] */
  function add(field, value, editable = true) {
    fields.push(field);
    values[field.id] = value;
    if (editable) editableFields.push(field.id);
  }
  if (advertised && config.TranscodingMaxWidth != null && atLeast(info.Version, '4.9.0.39')) {
    add(resolution(config.TranscodingMaxWidth, tr), String(config.TranscodingMaxWidth));
  }
  if (advertised && typeof config.EnableOnTheFlyAttachmentExtraction === 'boolean' && atLeast(info.Version, '4.9.0.48')) {
    add({ id: 'extractFonts', kind: 'switch', label: tr('Extract embedded fonts during playback') }, config.EnableOnTheFlyAttachmentExtraction);
  }
  if (paid && !writable) fields.push({ id: 'subscription', kind: 'status-card', label: 'Emby Premiere',
    description: tr('Settings marked by the server require an active Premiere subscription.') });
  add({ id: 'mode', label: tr('Hardware acceleration'), kind: 'select', required: true, options: [
    { value: 'off', label: tr('Disabled') }, { value: 'auto', label: 'Automatic', labelKey: 'server:choice_auto' },
    ...(groups.length || mode === 2 ? [{ value: 'manual', label: tr('Choose codecs and priority') }] : []),
  ] }, modes[mode], writable);
  if (!groups.length) fields.push({ id: 'empty', kind: 'status-card', label: tr('No hardware codecs are available.') });
  for (const { field, selection } of groups) add(field, selection, writable);
  /** @type {State} */
  const state = { schema: { version: 1, sections: [{ id: 'video', title: tr('Video transcoding'), fields }] },
    values, editableFields, baselineSnapshot: {} };
  const hardware = JSON.stringify([mode, config.HardwareAccelerationType, config.CodecConfigurations,
    groups.map(({ devices, field }) => [field.label, devices]), writable, paid]);
  const tag = response.headers.get('etag');
  return { state, config, groups, stored, hardware, tag };
}

/** @typedef {Awaited<ReturnType<typeof readTranscoding>>} Review */
/** @param {Review} prior @param {Review} latest @param {Readonly<Wire>} changes
 * @param {(path: string, init?: RequestInit) => Promise<Response>} request @param {() => Promise<Review>} read
 * @param {() => void} revoke */
export async function saveTranscoding(prior, latest, changes, request, read, revoke) {
  if (!record(changes)) throw Error('forbidden');
  const { config, state, groups, stored, tag } = latest;
  const fields = state.schema.sections.flatMap(section => section.fields);
  const draft = { ...state.values, ...changes };
  let hardware = false;
  for (const [id, value] of Object.entries(changes)) {
    const field = fields.find(entry => entry.id === id);
    if (!field || !prior.state.editableFields?.includes(id) || !state.editableFields?.includes(id)) throw Error('forbidden');
    if (id === 'maxWidth' || id === 'extractFonts') {
      if (state.values[id] !== prior.state.values[id]) throw Error('configuration-changed');
    } else {
      if (prior.hardware !== latest.hardware) throw Error('configuration-changed');
      if (id !== 'mode' && draft.mode !== 'manual') throw Error('forbidden');
      hardware = true;
    }
    if (value === undefined || fieldValueIssue(field, value)) throw Error('invalid-setting');
  }
  if (!Object.keys(changes).length) return latest;
  const next = { ...config };
  if (Object.hasOwn(changes, 'maxWidth')) next.TranscodingMaxWidth = Number(draft.maxWidth);
  if (Object.hasOwn(changes, 'extractFonts')) next.EnableOnTheFlyAttachmentExtraction = draft.extractFonts;
  if (hardware) {
    next.HardwareAccelerationMode = modes.indexOf(String(draft.mode));
    next.HardwareAccelerationType = null;
    next.CodecConfigurations = draft.mode === 'manual' ? manualConfiguration(groups, stored, changes) : [];
  }
  const headers = tag && !tag.startsWith('W/') ? { 'If-Match': tag } : undefined;
  revoke();
  await request(configPath, { method: 'POST', headers, body: JSON.stringify(next) });
  const saved = await read();
  for (const id of ['mode', 'extractFonts', 'maxWidth']) {
    if (Object.hasOwn(changes, id) && saved.state.values[id] !== draft[id]) throw Error('configuration-changed');
  }
  if (hardware) {
    if (saved.state.values.mode !== draft.mode) throw Error('configuration-changed');
    const expected = configuration(next.CodecConfigurations);
    for (const [key, entry] of expected) {
      const actual = saved.stored.get(key);
      if (actual?.enabled !== entry.enabled || actual.priority !== entry.priority) throw Error('configuration-changed');
    }
  }
  return saved;
}
