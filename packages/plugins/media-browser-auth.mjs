// @ts-check
import client from '../../package.json' with { type: 'json' };

export const clientName = 'MediaManager';

/** @param {string} deviceId @param {string} [version] @param {string} [deviceName] @param {string} [name] */
export function authorizationHeader(deviceId, version = client.version, deviceName = clientName, name = clientName) {
  return 'MediaBrowser Client="' + name + '", Device="' + encodeURIComponent(deviceName) +
    '", DeviceId="' + encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(version) + '"';
}

/** @param {string} id */
export function isManagementIdentity(id) {
  return /^(?:0{32}|0{8}-(?:0{4}-){3}0{12})$/.test(id);
}
