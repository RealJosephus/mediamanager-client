// @ts-check

const aliases = new Map([
  ['InternalHttpPort', 'HttpServerPortNumber'], ['InternalHttpsPort', 'HttpsPortNumber'], ['PublicHttpPort', 'PublicPort'],
]);
const transportKeys = ['EnableHttps', 'RequireHttps', 'IsBehindProxy'];
const fields = ['LocalNetworkSubnets', 'LocalNetworkAddresses', 'InternalHttpPort', 'InternalHttpsPort', 'EnableRemoteAccess',
  'RemoteIPFilter', 'IsRemoteIPFilterBlacklist', 'RemoteClientBitrateLimit', 'SimultaneousStreamLimit', 'PublicHttpPort',
  'PublicHttpsPort', 'WanDdns', 'CertificatePath', 'CertificatePassword', 'EnableUPnP'];
const keySet = new Set([...transportKeys, ...fields.map(key => aliases.get(key) ?? key)]);
const ports = new Set([...aliases.keys(), 'PublicHttpsPort']);
const limits = new Set(['SimultaneousStreamLimit', 'RemoteClientBitrateLimit']);

// Network options belong to the full server document. Keep optional values
// absent on the wire until the administrator actually changes them.
/** @type {import('../media-browser-admin.mjs').InlineNetwork} */
export const inlineNetwork = {
  keys: keySet,
  // The Emby compatibility endpoint accepts but never returns this secret.
  // An endpoint that does return it must still reflect the submitted change.
  writeOnly(key, before, after) {
    return key === 'CertificatePassword' && !before[key] && !after[key];
  },
  read(document) {
    /** @type {Record<string, unknown>} */
    const record = {};
    for (const key of fields) {
      const name = aliases.get(key) ?? key;
      const value = document[name];
      if (key === 'CertificatePassword' || key === 'CertificatePath' || key === 'WanDdns') record[key] = value ?? '';
      else if (['LocalNetworkAddresses', 'LocalNetworkSubnets', 'RemoteIPFilter'].includes(key)) record[key] = value ?? [];
      else if (key === 'EnableRemoteAccess') record[key] = value ?? true;
      else if (ports.has(key) || limits.has(key)) {
        if (value == null && !limits.has(key)) continue;
        if (value != null && typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) throw Error('response');
        record[key] = Number(value ?? 0);
      } else if (value != null) record[key] = value;
    }
    record.HttpsMode = document.IsBehindProxy ? 'proxy' : document.RequireHttps ? 'required' : document.EnableHttps ? 'enabled' : 'disabled';
    return record;
  },
  fields(input, tr) {
    return input.map(field => {
      if (ports.has(field.id)) return { ...field, min: 1 };
      if (field.id === 'WanDdns') return { ...field, labelKey: undefined, label: tr('External domain name') };
      if (limits.has(field.id)) return { ...field, labelKey: undefined,
        label: field.id === 'SimultaneousStreamLimit' ? tr('Simultaneous stream limit') : tr('Remote bitrate limit (bit/s)'),
        description: tr('Use 0 for no limit.'), required: true, min: 0, max: 2147483647, step: 1 };
      if (field.id === 'HttpsMode') return { id: field.id, label: tr('Secure connections'), kind: 'select', required: true, options: [
        { value: 'disabled', label: tr('Disable HTTPS') }, { value: 'enabled', label: tr('Allow HTTPS') },
        { value: 'required', label: tr('Require HTTPS') }, { value: 'proxy', label: tr('Handled by a reverse proxy') },
      ] };
      return field;
    });
  },
  merge(document, settings, changed) {
    const result = { ...document };
    for (const key of changed) {
      if (key === 'HttpsMode') {
        result.EnableHttps = settings.HttpsMode !== 'disabled';
        result.RequireHttps = settings.HttpsMode === 'required';
        result.IsBehindProxy = settings.HttpsMode === 'proxy';
      } else {
        const name = aliases.get(key) ?? key;
        if (!keySet.has(name)) throw Error('forbidden');
        const value = settings[key];
        result[name] = (name === 'CertificatePath' || name === 'CertificatePassword') && value === '' ? null
          : typeof document[name] === 'string' && typeof value === 'number' ? String(value) : value;
      }
    }
    return result;
  },
};
