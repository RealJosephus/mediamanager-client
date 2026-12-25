// @ts-check
import { fieldValueIssue, isRecordList } from '../plugin-sdk/src/ui-values.ts';

/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */

const extensions = 'AllowOnDemandMetadataBasedKeyframeExtractionForExtensions';
const codecs = ['h264', 'hevc', 'mpeg1video', 'mpeg2video', 'mpeg4', 'vc1', 'vp8', 'vp9', 'av1'];
const tone = { min: 0, step: 0.00001 };
const crf = { min: 0, max: 51, step: 1 };
const seconds = { min: 10, max: 3600, step: 1 };
const ranges = new Map(Object.entries({
  VppTonemappingBrightness: { ...tone, max: 100 },
  VppTonemappingContrast: { ...tone, min: 1, max: 2 },
  TonemappingDesat: tone, TonemappingPeak: tone, TonemappingParam: tone,
  DownMixAudioBoost: { min: 0.5, max: 3, step: 0.1 },
  H264Crf: crf, H265Crf: crf,
  ThrottleDelaySeconds: seconds, SegmentKeepSeconds: seconds,
  MaxMuxingQueueSize: { min: 0, max: 2147483647, step: 1 },
  SubtitleExtractionTimeoutMinutes: { min: 0, max: Math.floor(4294967294 / 60000), step: 1 },
}));

/** @param {string} id @param {unknown} value @param {string} label @param {Translate} tr
 * @returns {{field: Field, value: unknown} | undefined} */
export function encoderInput(id, value, label, tr) {
  const common = { id, label, labelKey: 'server:setting_' + id };
  if (id === 'EncoderAppPath' || id === 'EncoderAppPathDisplay') {
    // The configuration store rejects replacement executables. Only the server
    // can report the actual path, which may come from its startup arguments.
    return { field: { ...common, kind: 'status-card', ...!value && { statusKey: 'server:choice_None' } }, value: value || 'None' };
  }
  if (id === 'VaapiDevice' || id === 'QsvDevice') {
    if (value != null && typeof value !== 'string') throw Error('response');
    return { field: { ...common, kind: 'text' }, value: value ?? '' };
  }
  if (id === 'HardwareDecodingCodecs') {
    if (value != null && (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item))) throw Error('response');
    const choices = new Set([...codecs, ...value ?? []]);
    return { field: { ...common, kind: 'multiselect', options: Array.from(choices, value => ({ value, label: value })) }, value: value ?? [] };
  }
  if (id === extensions) {
    if (value != null && (!Array.isArray(value) || !value.every(item => typeof item === 'string'))) throw Error('response');
    return { field: { ...common, kind: 'record-list', columns: [{ id: 'extension', label: tr('File extension'), required: true }] },
      value: (value ?? []).map(extension => ({ extension })) };
  }
  if (id === 'EncodingThreadCount') {
    if (typeof value !== 'number' || !Number.isInteger(value)) throw Error('response');
    const choices = new Set([-1, ...Array.from({ length: 16 }, (_, index) => index + 1), 0, value]);
    return { field: { ...common, kind: 'select', required: true, options: Array.from(choices, count =>
      count === -1 ? { value: '-1', label: 'Automatic', labelKey: 'server:choice_auto' }
        : { value: String(count), label: count ? tr.number(count) : tr('Maximum threads') }) }, value: String(value) };
  }
  const limits = ranges.get(id);
  if (limits) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw Error('response');
    return { field: { ...common, ...limits, kind: 'number', required: true }, value };
  }
}

/** @param {Field} field @param {unknown} value */
export function encoderValue(field, value) {
  if (fieldValueIssue(field, value)) throw Error('invalid-setting');
  if (field.id === 'EncodingThreadCount' && field.kind === 'select') return Number(value);
  if (field.id !== extensions || !isRecordList(value, field.columns)) throw Error('invalid-setting');
  const result = value.map(row => String(row.extension).trim().replace(/^\.+/, '').toLowerCase());
  if (result.some(entry => !/^[a-z0-9][a-z0-9_-]*$/.test(entry)) || new Set(result).size !== result.length) throw Error('invalid-setting');
  return result;
}
