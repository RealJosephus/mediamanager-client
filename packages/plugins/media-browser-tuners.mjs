// @ts-check
import { atLeast } from './presentation.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {Record<string, unknown> & { Type: string, Url: string, DeviceId?: string | null, FriendlyName?: string | null }} Device */
/** @typedef {import('./media-browser-live.mjs').Entry} Entry */

/** The Jellyfin dashboard supplies these initial values in its form. Servers
 * with the tuner template endpoint provide their own supported settings.
 * @param {Request} request @param {string} type @param {string | null} jellyfin
 * @returns {Promise<Record<string, unknown>>} */
export async function tunerTemplate(request, type, jellyfin) {
  if (jellyfin !== null) {
    const shared = atLeast(jellyfin, '10.10');
    const rate = shared ? { FallbackMaxStreamingBitrate: 30000000 } : {};
    return type === 'hdhomerun'
      ? { ...rate, ImportFavoritesOnly: false, AllowHWTranscoding: false }
      : { ...rate, TunerCount: 0, EnableStreamLooping: false, IgnoreDts: true,
        ...shared && { AllowFmp4TranscodingContainer: false, AllowStreamSharing: true },
        ...atLeast(jellyfin, '10.11') && { ReadAtNativeFramerate: true } };
  }
  try {
    const data = await (await request('LiveTv/TunerHosts/Default/' + encodeURIComponent(type))).json();
    if (!data || typeof data !== 'object' || Array.isArray(data)
      || (data.Type != null && (!text(data.Type) || data.Type.toLowerCase() !== type)))
      throw Error('response');
    return data;
  } catch (error) {
    // Older servers have the add endpoint but no template endpoint.
    const status = /** @type {{ status?: number }} */ (error)?.status;
    if (status === 404 || status === 405) return {};
    throw error;
  }
}

/** @param {unknown} value @returns {value is string} */
function text(value) {
  return typeof value === 'string' && !!value.trim() && !/[\u0000-\u001f]/.test(value);
}

/** @param {Device} item */
export function deviceIdentity(item) {
  return JSON.stringify([item.Type.toLowerCase(), item.DeviceId?.toLowerCase(), item.Url]);
}

/** @param {Device} device @param {Entry[]} configured */
export function configuredDevice(device, configured) {
  return configured.some(host => text(device.DeviceId) && text(host.DeviceId)
    && host.DeviceId.toLowerCase() === device.DeviceId.toLowerCase()
    || host.Type.toLowerCase() === device.Type.toLowerCase() && host.Url === device.Url);
}

/** @param {Request} request @param {boolean} legacy @returns {Promise<Device[]>} */
export async function discoverTuners(request, legacy) {
  const operation = legacy ? 'Discvover' : 'Discover';
  const devices = await (await request('LiveTv/Tuners/' + operation + '?NewDevicesOnly=true', { timeoutMs: 120000 })).json();
  if (!Array.isArray(devices)) throw Error('response');
  /** @type {Map<string, Device>} */
  const results = new Map();
  for (const device of devices) {
    if (!device || !text(device.Type) || !text(device.Url)
      || (device.DeviceId != null && typeof device.DeviceId !== 'string')
      || (device.FriendlyName != null && typeof device.FriendlyName !== 'string')) throw Error('response');
    // A broadcast can produce multiple responses from one adapter. Keep raw
    // endpoints and device identities private and never take an existing Id.
    const identity = deviceIdentity(device);
    if (!results.has(identity)) results.set(identity, device);
  }
  return [...results.values()];
}
