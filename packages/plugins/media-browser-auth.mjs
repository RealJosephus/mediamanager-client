// @ts-check
import client from '../../package.json' with { type: 'json' };

export const clientName = 'MediaManager';

/** @param {string} deviceId @param {string} [version] @param {string} [deviceName] */
export function authorizationHeader(deviceId, version = client.version, deviceName = clientName) {
  return 'MediaBrowser Client="' + clientName + '", Device="' + encodeURIComponent(deviceName) +
    '", DeviceId="' + encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(version) + '"';
}
