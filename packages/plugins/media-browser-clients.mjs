// @ts-check
import { action } from './media-browser-controls.mjs';
import { controllableSessions, playstatePath } from './device-playback.mjs';
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{ Id: string, Name?: string, CustomName?: string, LastUserId?: string, LastUserName?: string, AppName?: string,
 *   AppVersion?: string, DateLastActivity?: string }} Device */
/** @typedef {{ Id: string, DeviceId?: string, DeviceName?: string, UserId?: string, UserName?: string, Client?: string, ApplicationVersion?: string,
 *   LastActivityDate?: string, NowPlayingItem?: {Id?: string, Name?: string}, IsActive?: boolean, SupportsRemoteControl?: boolean,
 *   SupportedCommands?: string[], PlayState?: {PlaySessionId?: string, IsPaused?: boolean, PlayMethod?: string, PositionTicks?: number} }} Session */

/** @param {unknown[]} values */
function line(values) { return values.filter(value => typeof value === 'string' && value.trim()).join(' · '); }

/** @param {string} page @param {string} title @param {Section[]} sections @param {Snapshot} values @param {unknown[]} targets @returns {State} */
function state(page, title, sections, values, targets) {
  if (!sections.length) return { schema: { version: 1, sections: [{ id: page, title, fields: [
    { id: 'empty', kind: 'status-card', label: title, statusKey: 'server:noEntries' },
  ] }] }, values: { empty: 'No entries available.' }, baselineSnapshot: { page, targets } };
  return { schema: { version: 1, sections }, values, baselineSnapshot: { page, targets } };
}

/** @param {Device} row */
function deviceIdentity(row) {
  return { id: row.Id, name: row.Name ?? '', custom: row.CustomName ?? '', user: row.LastUserId ?? '', app: row.AppName ?? '' };
}

/** @param {Session} row */
function sessionIdentity(row) {
  return { id: row.Id, device: row.DeviceId ?? '', user: row.UserId ?? '', play: row.PlayState?.PlaySessionId ?? '',
    item: row.NowPlayingItem?.Id ?? '', paused: row.PlayState?.IsPaused === true };
}

/**
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ currentUser?: string, deviceId?: string, postDeletes?: boolean, deviceNames?: boolean }} options
 */
export function connectedClients(request, { currentUser, deviceId, postDeletes = false, deviceNames = true }) {
  /** @returns {Promise<Device[]>} */
  async function devices() {
    const data = await (await request('Devices')).json();
    const rows = Array.isArray(data) ? data : data?.Items;
    if (!Array.isArray(rows) || rows.some(row => typeof row?.Id !== 'string' || !row.Id)) throw Error('response');
    return rows;
  }

  /** @param {Device} device */
  function removable(device) {
    // A single query value containing a comma is bound as multiple device IDs on some versions.
    return device.Id !== deviceId && !device.Id.includes(',') && device.Id === device.Id.trim();
  }

  async function devicePage() {
    const rows = await devices();
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {Section[]} */
    const sections = rows.map((row, i) => {
      const title = row.CustomName || row.Name || row.Id;
      const id = 'info:' + i;
      values[id] = [row.Id, line([row.AppName, row.AppVersion]), line([row.LastUserName, row.DateLastActivity])].filter(Boolean).join('\n');
      /** @type {Field[]} */
      const fields = [{ id, kind: 'status-card', label: 'Device details' }];
      if (deviceNames) {
        values['name:' + i] = row.CustomName ?? '';
        fields.push({ id: 'name:' + i, kind: 'text', label: 'Custom name (leave blank for the original name)' },
          action('renameDevice:' + i, 'Save name', 'Change the display name for ' + title + '?'));
      }
      if (removable(row)) fields.push(action('removeDevice:' + i, 'Remove device', 'Revoke the sign-ins for ' + title + ' (' + row.Id + ')?'));
      return { id: 'device:' + i, title, fields };
    });
    return state('devices', 'Registered devices', sections, values, rows.map(deviceIdentity));
  }

  /** @returns {Promise<{ rows: Session[], permitted: Set<string> }>} */
  async function sessions() {
    const rows = await (await request('Sessions')).json();
    if (!Array.isArray(rows) || rows.some(row => typeof row?.Id !== 'string' || !row.Id)) throw Error('response');
    const remote = rows.filter(row => row.SupportsRemoteControl === true && row.IsActive !== false
      && row.DeviceId && row.DeviceId !== deviceId && /^[a-zA-Z0-9_-]{1,256}$/.test(row.Id));
    const permitted = new Set(remote.map(row => String(row.Id)));
    if (permitted.size && currentUser) {
      // Being an administrator does not grant remote control of another user's session.
      const granted = await controllableSessions(request, currentUser);
      for (const id of permitted) if (!granted.some(row => row.Id === id)) permitted.delete(id);
    }
    return { rows, permitted };
  }

  async function sessionPage() {
    const { rows, permitted } = await sessions();
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {Section[]} */
    const sections = [];
    for (const [i, row] of rows.entries()) {
      const target = sessionIdentity(row);
      const title = line([row.DeviceName, row.UserName]) || row.Client || row.Id;
      const ticks = row.PlayState?.PositionTicks;
      const position = typeof ticks === 'number' && Number.isFinite(ticks) ? Math.floor(ticks / 10_000_000) + ' s' : '';
      const id = 'session:' + i;
      values[id] = [line([row.Client, row.ApplicationVersion, row.LastActivityDate]),
        line([row.NowPlayingItem?.Name, row.PlayState?.PlayMethod, position])].filter(Boolean).join('\n') || row.Id;
      /** @type {Field[]} */
      const fields = [{ id, kind: 'status-card', label: !target.item ? 'Session' : target.paused ? 'Paused' : 'Playing' }];
      if (target.item && permitted.has(row.Id)) {
        const verb = target.paused ? 'Resume' : 'Pause';
        fields.push(action((target.paused ? 'resume:' : 'pause:') + i, verb, verb + ' playback on ' + title + '?'),
          action('stop:' + i, 'Stop', 'Stop playback on ' + title + '?'));
      }
      sections.push({ id: 'client:' + i, title, fields });
      if (permitted.has(row.Id) && row.SupportedCommands?.includes('DisplayMessage')) {
        values['message:' + i] = '';
        sections.push({ id: 'send:' + i, title: 'Message · ' + title, fields: [
          { id: 'message:' + i, kind: 'text', label: 'Message', required: true },
          action('notify:' + i, 'Send message', 'Display this message on ' + title + '?'),
        ] });
      }
    }
    return state('sessions', 'Sessions', sections, values, rows.map(sessionIdentity));
  }

  /** @param {string} id @param {Snapshot} inputs @param {Snapshot} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, inputs, baseline) {
    if (!/^[A-Za-z]+:\d+$/.test(id) || !Array.isArray(baseline.targets)) throw Error('forbidden');
    const [command, index] = id.split(':');
    const prior = baseline.targets[Number(index)];
    if (!prior) throw Error('forbidden');
    if (baseline.page === 'devices' && (command === 'removeDevice' || command === 'renameDevice')) {
      const matches = (await devices()).filter(row => row.Id === prior.id);
      const [row] = matches;
      if (matches.length !== 1 || !row || JSON.stringify(deviceIdentity(row)) !== JSON.stringify(prior)) throw Error('configuration-changed');
      const query = new URLSearchParams({ id: row.Id });
      if (command === 'removeDevice') {
        if (!removable(row)) throw Error('forbidden');
        await request((postDeletes ? 'Devices/Delete?' : 'Devices?') + query, { method: postDeletes ? 'POST' : 'DELETE' });
        return { outcome: 'completed', message: 'Device removed.' };
      }
      const custom = inputs['name:' + index];
      if (!deviceNames || typeof custom !== 'string') throw Error('forbidden');
      await request('Devices/Options?' + query, { method: 'POST', body: JSON.stringify({ CustomName: custom.trim() || null }) });
      return { outcome: 'completed', message: 'Device name saved.' };
    }
    if (baseline.page !== 'sessions') throw Error('forbidden');
    const { rows, permitted } = await sessions();
    const matches = rows.filter(row => row.Id === prior.id);
    const [row] = matches;
    if (matches.length !== 1 || !row || JSON.stringify(sessionIdentity(row)) !== JSON.stringify(prior)) throw Error('configuration-changed');
    if (!permitted.has(row.Id)) throw Error('forbidden');
    if (command === 'notify' && row.SupportedCommands?.includes('DisplayMessage')) {
      const message = inputs['message:' + index];
      if (typeof message !== 'string' || !message.trim()) throw Error('invalid-setting');
      await request('Sessions/' + encodeURIComponent(row.Id) + '/Message', { method: 'POST', body: JSON.stringify({ Text: message.trim() }) });
      return { outcome: 'completed', message: 'Message sent.' };
    }
    if (!prior.item || (command !== 'stop' && command !== 'resume' && command !== 'pause')
      || (command === 'pause' && prior.paused) || (command === 'resume' && !prior.paused)) throw Error('forbidden');
    await request(playstatePath(row.Id, command), { method: 'POST' });
    return { outcome: 'completed', message: 'Playback command sent.' };
  }

  return { devicePage, sessionPage, act };
}
