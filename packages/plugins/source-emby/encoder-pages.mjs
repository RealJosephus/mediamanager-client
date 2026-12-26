// @ts-check
import { fieldValueIssue } from '../../plugin-sdk/src/ui-values.ts';
import { json, record, rows } from '../media-browser-values.mjs';
import { resolution } from './transcoding.mjs';
import { hardwareEditor, hardwarePage } from './hardware.mjs';
import { imageEditor, imagePage } from './image-tonemapping.mjs';

/** @typedef {import('../../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceAdminActionResult} ActionResult */
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('./generic-edit.mjs').WireObject} Wire */
/** @typedef {import('./generic-edit.mjs').Translate} Translate */
/** @typedef {(path: string, init?: RequestInit) => Promise<Response>} Request */
/** @typedef {{ request: Request; get: (path: string) => Promise<unknown>; tr: Translate; verify: () => Promise<Wire>;
 * child: (open: () => Promise<Editor>) => string }} Context */
/** @typedef {{ state: State; save?: (changes: Readonly<Wire>, consume: () => void) => Promise<State>;
 * preview?: (selection: Readonly<Wire>) => Promise<State>;
 * act?: (id: string, values: Readonly<Wire>, consume: () => void) => Promise<ActionResult>;
 * close?: () => Promise<void> }} Editor */

const configuration = 'System/Configuration/encoding';
export const videoLimits = 'encoder-output';
const formats = new Map([
  ['TonemapHdr10', 'HDR10'], ['TonemapHdr10Plus', 'HDR10+'], ['TonemapHdrDovi', 'DV 5/8'], ['TonemapHdrHlg', 'HLG'],
]);
const changed = () => Error('configuration-changed');
const forbidden = () => Error('forbidden');
const invalid = () => Error('invalid-setting');
/** @param {unknown} a @param {unknown} b */
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Bind the two integrated controllers to one installed plugin. Neither
 * controller is executable in this client and no resource URL is followed.
 * @param {Wire[]} menu */
export function encoderOwner(menu) {
  const hardware = menu.filter(item => item.Name === 'Hwa' && !item.Href);
  const settings = menu.filter(item => item.Name === 'Transcoding' && !item.Href);
  const id = hardware[0]?.PluginId;
  if (hardware.length !== 1 || settings.length !== 1 || typeof id !== 'string' ||
      !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(id) ||
      hardware[0]?.MenuSection !== 'transcoding' || hardware[0].EnableInMainMenu !== true ||
      settings[0]?.PluginId !== id) return;
  return id.toLowerCase();
}

/** @param {Translate} tr */
export function encoderLinks(tr) {
  return [{ value: videoLimits, label: tr('Video transcoding') }, { value: hardwarePage, label: tr('Hardware acceleration') },
    { value: imagePage, label: tr('Image tone mapping') }];
}

/** @param {Wire} config @param {Translate} tr @returns {State} */
function outputState(config, tr) {
  /** @type {Field[]} */
  const fields = [];
  /** @type {Wire} */
  const values = {};
  if (config.TranscodingMaxWidth != null) {
    fields.push(resolution(config.TranscodingMaxWidth, tr));
    values.maxWidth = String(config.TranscodingMaxWidth);
  }
  if (typeof config.EnableAV1Conversions === 'boolean') {
    fields.push({ id: 'av1', kind: 'switch', label: tr('Allow AV1 conversions') });
    values.av1 = config.EnableAV1Conversions;
  }
  if (config.DisabledToneMappingFormats != null) {
    const disabled = config.DisabledToneMappingFormats;
    if (!Array.isArray(disabled) || disabled.some(value => typeof value !== 'string')) throw Error('response');
    const options = Array.from(formats, ([value, label]) => ({ value, label }));
    fields.push({ id: 'toneFormats', kind: 'multiselect', label: tr('Tone mapping formats'), options });
    values.toneFormats = options.map(option => option.value).filter(value => !disabled.includes(value));
  }
  if (typeof config.EnableToneMapForImageExtraction === 'boolean') {
    fields.push({ id: 'toneImages', kind: 'switch', label: tr('Tone map extracted images') });
    values.toneImages = config.EnableToneMapForImageExtraction;
  }
  if (!fields.length) throw Error('unsupported');
  return { schema: { version: 1, sections: [{ id: 'output', title: tr('Video transcoding'), fields }] },
    values, editableFields: fields.map(field => field.id), baselineSnapshot: {} };
}

/** @param {Context} context @returns {Promise<Editor>} */
async function outputEditor({ verify, request, tr }) {
  async function load() {
    await verify();
    const response = await request(configuration, { cache: 'no-store' });
    const config = await json(response);
    if (!record(config)) throw Error('response');
    return { config, tag: response.headers.get('etag'), state: outputState(config, tr) };
  }
  let prior = await load();
  return { state: prior.state, async save(changes, consume) {
    if (!record(changes)) throw forbidden();
    const { state, config, tag } = await load();
    /** @type {Wire} */
    const expected = {};
    for (const [id, value] of Object.entries(changes)) {
      if (!prior.state.editableFields?.includes(id)) throw forbidden();
      const field = state.schema.sections[0]?.fields.find(item => item.id === id);
      if (!field || !equal(prior.state.values[id], state.values[id])) throw changed();
      if (value == null || fieldValueIssue(field, value)) throw invalid();
      expected[id] = value;
      if (id === 'maxWidth') config.TranscodingMaxWidth = Number(value);
      else if (id === 'av1') config.EnableAV1Conversions = value;
      else if (id === 'toneImages') config.EnableToneMapForImageExtraction = value;
      else if (id === 'toneFormats' && Array.isArray(value) && Array.isArray(config.DisabledToneMappingFormats)) {
        // Empty means all four known formats are disabled. Keep any future
        // server formats in their existing state.
        const keys = [...formats.keys()];
        config.DisabledToneMappingFormats = [...config.DisabledToneMappingFormats.filter(item => !formats.has(item)),
          ...keys.filter(item => !value.includes(item))];
        expected[id] = keys.filter(item => value.includes(item));
      } else throw forbidden();
    }
    consume();
    if (!Object.keys(changes).length) {
      prior = { state, config, tag };
      return state;
    }
    const headers = tag && !tag.startsWith('W/') ? { 'If-Match': tag } : undefined;
    const saved = await request(configuration, { method: 'POST', headers, body: JSON.stringify(config) });
    await saved.body?.cancel();
    const refreshed = await load();
    if (Object.entries(expected).some(([id, value]) => !equal(value, refreshed.state.values[id]))) throw changed();
    prior = refreshed;
    return refreshed.state;
  } };
}

/** @param {Request} request @returns {Promise<Wire>} */
export async function initializedGraph(request) {
  const signal = AbortSignal.timeout(20000);
  for (let attempt = 0; ; attempt++) {
    try {
      const graph = await json(await request('Encoding/HwaConfig', { signal, cache: 'no-store' }));
      if (!record(graph) || typeof graph.IsInitialized !== 'boolean') throw Error('response');
      if (graph.IsInitialized) return graph;
    } catch (error) {
      if (!(error instanceof Error && 'status' in error && error.status === 503)) throw error;
    }
    if (attempt === 9 || signal.aborted) throw Object.assign(Error('request'), { status: 503 });
    await new Promise(resolve => setTimeout(resolve, 2000));
    if (signal.aborted) throw Object.assign(Error('request'), { status: 503 });
  }
}

/** @param {Request} request @param {() => Promise<Wire[]>} menu @param {string} owner
 * @param {string} serverId @param {Translate} tr @param {string} page @param {Context['child']} child @returns {Promise<Editor>} */
export async function openEncoder(request, menu, owner, serverId, tr, page, child) {
  /** @param {string} path */
  const get = async path => json(await request(path, { cache: 'no-store' }));
  async function verify() {
    const [info, listing] = await Promise.all([get('System/Info'), menu()]);
    if (!record(info) || info.Id !== serverId) throw Error('unauthorized');
    if (!owner || encoderOwner(listing) !== owner) throw changed();
    return info;
  }
  await verify();
  const graph = await initializedGraph(request);
  const context = { request, get, verify, tr, child };
  if (page === videoLimits) return outputEditor(context);
  if (page === hardwarePage) return hardwareEditor(context, graph);
  if (page === imagePage) return imageEditor(context);
  throw forbidden();
}
