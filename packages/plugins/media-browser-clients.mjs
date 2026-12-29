// @ts-check
import { action } from './media-browser-controls.mjs';
import { sessionViewers } from './media-browser-viewers.mjs';
import { streamInfo } from './media-browser-stream-info.mjs';
import { canNavigate, controllableSessions, modePayload, playbackIdentity, playstatePath, queueState, seconds, seekPath, soundControls, soundPayload,
  trackControls, trackPayload, videoScreenControls } from './device-playback.mjs';
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{path: string, revision(row: Snapshot): string, write(tag: string): import('./media-browser-admin.mjs').AdminRequest}} DeviceReview */
/** @typedef {{ Id: string, ReportedDeviceId?: string, Name?: string, CustomName?: string, LastUserId?: string, LastUserName?: string, AppName?: string,
 *   AppVersion?: string, DateLastActivity?: string }} Device */
/** @typedef {{ Id: string, DeviceId?: string, DeviceName?: string, UserId?: string, UserName?: string, Client?: string, ApplicationVersion?: string,
 *   LastActivityDate?: string, NowPlayingItem?: {Id?: string, Name?: string, RunTimeTicks?: string | number, MediaStreams?: unknown[]}, IsActive?: boolean, SupportsRemoteControl?: boolean,
 *   TranscodingInfo?: Snapshot | null, NowViewingItem?: {Id?: string, Name?: string},
 *   ServerId?: string, PlaylistItemId?: string, SupportedCommands?: string[], AdditionalUsers?: {UserId: string, UserName: string}[],
 *   PlayState?: {PlaySessionId?: string, MediaSourceId?: string, LiveStreamId?: string, IsPaused?: boolean, PlayMethod?: string,
 *     PositionTicks?: string | number, CanSeek?: boolean, IsMuted?: boolean, VolumeLevel?: number, AudioStreamIndex?: number, SubtitleStreamIndex?: number} }} Session */

/** @param {unknown[]} values */
function line(values) { return values.filter(value => typeof value === 'string' && value.trim()).join(' · '); }

/** @param {string} page @param {string} title @param {Section[]} sections @param {Snapshot} values @param {unknown[]} targets @returns {State} */
function state(page, title, sections, values, targets) {
  if (!sections.length) return { schema: { version: 1, sections: [{ id: page, title, fields: [
    { id: 'empty', kind: 'status-card', label: title, statusKey: 'server:noEntries' },
  ] }] }, values: { empty: 'No entries available.' }, baselineSnapshot: { page, targets } };
  return { schema: { version: 1, sections }, values, baselineSnapshot: { page, targets } };
}

/** @param {Session} row */
function sessionIdentity(row) { return { ...playbackIdentity(row), paused: row.PlayState?.IsPaused === true }; }

/**
 * @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ currentUser?: string, deviceId?: string, postDeletes?: boolean, orderField?: import('./device-playback.mjs').OrderField,
 *   deviceNames?: 'inline' | 'options', deviceReview?: DeviceReview, access?: { reportedIds?: boolean },
 *   viewerOptions?: import('./media-browser-viewers.mjs').ViewerOptions }} options
 */
export function connectedClients(tr, request, { currentUser, deviceId, postDeletes = false, orderField = 'PlaybackOrder', deviceNames = 'inline', deviceReview, access, viewerOptions }) {
  /** @type {Map<string, string>} */
  let identities = new Map();
  /** @type {Map<string, string>} */
  let deviceKeys = new Map();
  /** @type {Map<string, string>} */
  let sessionKeys = new Map();
  /** @type {Map<string, { id: string, reported: string }>} */
  let devicePages = new Map();
  let serial = 0;
  // The registration used by the Web delete endpoint can be distinct
  // from the persistent identifier sent at sign-in and used by policies.
  /** @param {Device} row */
  function reported(row) {
    const id = access?.reportedIds && row.ReportedDeviceId || row.Id;
    if (typeof id !== 'string' || /[\r\n]/u.test(id)) throw Error('response');
    return id;
  }

  /** @returns {Promise<{rows: Device[], ambiguous: (row: Device) => boolean}>} */
  async function devices() {
    const data = await (await request(deviceReview?.path ?? 'Devices', { cache: 'no-store' })).json();
    const rows = Array.isArray(data) ? data : data?.Items;
    if (!Array.isArray(rows) || rows.some(row => typeof row?.Id !== 'string' || !row.Id)) throw Error('response');
    const seen = new Set(), duplicate = new Set();
    for (const row of rows) {
      for (const id of new Set([row.Id, reported(row)])) {
        if (seen.has(id)) duplicate.add(id);
        seen.add(id);
      }
    }
    return { rows, ambiguous: row => duplicate.has(row.Id) || duplicate.has(reported(row)) };
  }

  /** @param {Device} row */
  function deviceIdentity(row) {
    return { id: row.Id, reported: reported(row), name: row.Name ?? '', custom: row.CustomName ?? '', user: row.LastUserId ?? '',
      username: row.LastUserName ?? '', app: row.AppName ?? '', version: row.AppVersion ?? '', revision: deviceReview?.revision(row) };
  }

  /** @param {Device} device */
  function removable(device) {
    // A single query value containing a comma is bound as multiple device IDs on some versions.
    return [device.Id, reported(device)].every(id => id !== deviceId && !id.includes(',') && id === id.trim());
  }

  // Some servers replace Name in the directory and expose CustomName
  // only via the options endpoint. Fetch it just for the selected device.
  /** @param {Device} row */
  async function withOptions(row) {
    const query = new URLSearchParams({ id: row.Id });
    const options = await (await request('Devices/Options?' + query, { cache: 'no-store' })).json();
    if (!options || typeof options !== 'object' || Array.isArray(options)
      || options.CustomName != null && typeof options.CustomName !== 'string') throw Error('response');
    return { ...row, CustomName: options.CustomName ?? '' };
  }

  /** @param {string} page */
  async function devicePage(page) {
    const detail = page !== 'devices';
    const target = detail && devicePages.get(page);
    if (detail && !target) throw Error('forbidden');
    const { rows: directory, ambiguous } = await devices();
    let rows = directory;
    if (target) {
      const current = directory.find(row => row.Id === target.id);
      if (!current || ambiguous(current) || reported(current) !== target.reported) throw Error('configuration-changed');
      rows = [await withOptions(current)];
    }
    const next = new Map();
    const links = new Map();
    /** @type {{ value: string, label: string }[]} */
    const pages = [];
    /** @type {Record<string, string>} */
    const actionDraftKeys = {};
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {Section[]} */
    const sections = rows.map((row, i) => {
      const title = row.CustomName || row.Name || row.Id;
      const id = 'info:' + i;
      values[id] = [reported(row), line([row.AppName, row.AppVersion]), line([row.LastUserName, tr.timestamp(row.DateLastActivity)])].filter(Boolean).join('\n');
      /** @type {Field[]} */
      const fields = [{ id, kind: 'status-card', label: tr('Device details') }];
      if (!ambiguous(row) && deviceNames === 'options' && !detail) {
        const value = 'device:' + ++serial;
        links.set(value, { id: row.Id, reported: reported(row) });
        pages.push({ value, label: title + ' · ' + reported(row) });
      } else if (!ambiguous(row)) {
        const key = JSON.stringify(deviceIdentity(row));
        const identity = deviceKeys.get(key) ?? 'device-' + ++serial;
        next.set(key, identity);
        actionDraftKeys['name:' + i] = identity;
        values['name:' + i] = row.CustomName ?? '';
        fields.push({ id: 'name:' + i, kind: 'text', label: tr('Custom name (leave blank for the original name)') },
          action('renameDevice:' + i, tr('Save name'), tr('Change the display name for {name}?', { name: title })));
      }
      if (!detail && !ambiguous(row) && removable(row)) fields.push(action('removeDevice:' + i, tr('Remove device'), tr('Revoke the sign-ins for {name}?', { name: title + ' (' + reported(row) + ')' })));
      return { id: 'device:' + i, title, fields };
    });
    if (!detail) devicePages = links;
    deviceKeys = next;
    return { ...state(page, tr('Registered devices'), sections, values,
      rows.map(row => ambiguous(row) ? null : deviceIdentity(row))), ...(pages.length && { pages }), actionDraftKeys };
  }

  /** @param {Session} row */
  function sessionControls(row) {
    const state = row.PlayState;
    const duration = state?.CanSeek === true && row.NowPlayingItem?.Id ? seconds(row.NowPlayingItem.RunTimeTicks) : undefined;
    return {
      duration: duration && duration > 0 ? duration : undefined,
      ...soundControls(row),
      screen: videoScreenControls(row),
      selection: row.NowPlayingItem?.Id ? trackControls(row) : undefined,
      order: state && row.NowPlayingItem?.Id ? queueState(row, orderField) : undefined,
      notify: Array.isArray(row.SupportedCommands) && row.SupportedCommands.includes('DisplayMessage'),
    };
  }

  /** @returns {Promise<{ rows: Session[], permitted: Set<string> }>} */
  async function sessions() {
    const rows = await (await request('Sessions', { cache: 'no-store' })).json();
    if (!Array.isArray(rows) || rows.some(row => typeof row?.Id !== 'string' || !row.Id)) throw Error('response');
    const remote = rows.filter(row => row.SupportsRemoteControl === true && row.IsActive !== false
      && row.DeviceId && row.DeviceId !== deviceId && /^[a-zA-Z0-9_-]{1,256}$/.test(row.Id));
    const seen = new Set(), duplicate = new Set();
    for (const { Id } of rows) {
      if (seen.has(Id)) duplicate.add(Id);
      seen.add(Id);
    }
    const permitted = new Set(remote.map(row => String(row.Id)).filter(id => !duplicate.has(id)));
    if (permitted.size && currentUser) {
      // Being an administrator does not grant remote control of another user's session.
      const granted = await controllableSessions(request, currentUser);
      for (const row of remote) {
        const matches = granted.filter(entry => entry.Id === row.Id);
        const [match] = matches;
        if (matches.length !== 1 || !match || JSON.stringify(sessionIdentity(match)) !== JSON.stringify(sessionIdentity(row))
            || JSON.stringify(sessionControls(match)) !== JSON.stringify(sessionControls(row))) permitted.delete(row.Id);
      }
    }
    return { rows, permitted };
  }

  const viewers = sessionViewers(tr, request, sessions, viewerOptions, currentUser, deviceId);
  async function sessionPage() {
    const { rows, permitted } = await sessions();
    const visible = new Map();
    /** @type {Record<string, string>} */
    const actionDraftKeys = {};
    const next = new Map();
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {Section[]} */
    const sections = [];
    for (const [i, row] of rows.entries()) {
      const target = sessionIdentity(row);
      const title = line([row.DeviceName, row.UserName]) || line([row.Client]) || tr('Session') + ' ' + tr.number(i + 1);
      const current = seconds(row.PlayState?.PositionTicks);
      const controls = sessionControls(row);
      const order = controls.order?.controls;
      const queue = order?.queue;
      const position = current === undefined ? '' : tr.number(Math.floor(current)) +
        (controls.duration ? ' / ' + tr.number(Math.floor(controls.duration)) : '') + ' s';
      const id = 'session:' + i;
      const method = row.PlayState?.PlayMethod;
      const info = target.item && method !== 'DirectPlay' ? row.TranscodingInfo : undefined;
      const stream = !target.item ? '' : info?.IsAudioDirect === true && (info.IsVideoDirect === true || !info.VideoCodec) ? tr('Remux')
        : info?.IsVideoDirect === true ? tr('Direct stream') : method === 'Transcode' ? tr('Transcoding')
        : method === 'DirectPlay' || method === 'DirectStream' ? tr('Direct play') : '';
      values[id] = [line([row.Client, row.ApplicationVersion, tr.timestamp(row.LastActivityDate)]),
        line([row.NowPlayingItem?.Name, stream, position]),
        !target.item && row.NowViewingItem?.Id && typeof row.NowViewingItem.Name === 'string' && row.NowViewingItem.Name.trim() &&
          tr('Last viewed {name}', { name: row.NowViewingItem.Name }),
        queue && tr('Queue item {current} of {total}', { current: tr.number(queue.index + 1), total: tr.number(queue.length) }),
      ].filter(Boolean).join('\n') || tr('Unknown');
      /** @type {Field[]} */
      const fields = [{ id, kind: 'status-card', label: !target.item ? tr('Session') : target.paused ? tr('Paused') : tr('Playing') }];
      // Encoder progress changes independently of the remote command target.
      // Keep it out of sessionIdentity, the controls and editable drafts.
      const output = streamInfo(tr, info, row.NowPlayingItem?.MediaStreams, row.PlayState?.AudioStreamIndex);
      if (output) {
        values['output:' + i] = output;
        fields.push({ id: 'output:' + i, kind: 'status-card', label: tr('Server output') });
      }
      if (target.item && permitted.has(row.Id)) {
        const verb = target.paused ? 'Resume' : 'Pause';
        fields.push(action((target.paused ? 'resume:' : 'pause:') + i, tr(verb),
          tr(target.paused ? 'Resume playback on {name}?' : 'Pause playback on {name}?', { name: title })),
          action('stop:' + i, tr('Stop'), tr('Stop playback on {name}?', { name: title })));
        if (controls.screen.osd) fields.push(action('osd:' + i, tr('Toggle playback controls'),
          tr('Show or hide playback controls on {name}?', { name: title })));
        if (controls.screen.stats) fields.push(action('stats:' + i, tr('Toggle playback stats'),
          tr('Show or hide playback statistics on {name}?', { name: title })));
        if (controls.screen.fullscreen) fields.push(action('fullscreen:' + i, tr('Toggle fullscreen'),
          tr('Enter or exit fullscreen on {name}?', { name: title })));
        if (order && canNavigate(order, 'previous')) fields.push(action('previous:' + i, tr('Previous item'),
          tr('Play the previous item on {name}?', { name: title })));
        if (order && canNavigate(order, 'next')) fields.push(action('next:' + i, tr('Next item'),
          tr('Play the next item on {name}?', { name: title })));
        if (order?.shuffled !== undefined) fields.push(action('shuffle:' + i,
          tr(order.shuffled ? 'Restore queue order' : 'Shuffle queue'),
          tr(order.shuffled ? 'Restore the original queue order on {name}?' : 'Shuffle the queue on {name}?', { name: title })));
      }
      const sessionKey = JSON.stringify([row.Id, row.UserId, row.DeviceId]);
      const sectionId = (!visible.has(sessionKey) ? sessionKeys.get(sessionKey) : undefined) ?? 'client:' + ++serial;
      visible.set(sessionKey, sectionId);
      sections.push({ id: sectionId, title, fields });
      if (!permitted.has(row.Id)) continue;
      // Session directories reorder after every activity. Never restore drafts
      // by the numeric row or reuse a seek destination for another edition.
      const key = JSON.stringify([playbackIdentity(row), controls.selection?.tracks]);
      const identity = identities.get(key) ?? 'client-' + ++serial;
      next.set(key, identity);
      if (order?.repeat) {
        const field = 'repeatMode:' + i;
        const orderKey = JSON.stringify(['order', playbackIdentity(row), controls.order]);
        const draft = identities.get(orderKey) ?? 'client-' + ++serial;
        next.set(orderKey, draft);
        actionDraftKeys[field] = draft + ':repeat';
        values[field] = order.repeat;
        sections.push({ id: 'repeat:' + i, title: tr('Repeat mode') + ' · ' + title, fields: [
          { id: field, kind: 'select', label: tr('Repeat mode'), required: true, options: [
            { value: 'none', label: tr('Repeat off') }, { value: 'all', label: tr('Repeat all') }, { value: 'one', label: tr('Repeat one') },
          ] },
          action('setRepeat:' + i, tr('Set repeat mode'), tr('Change the repeat mode on {name}?', { name: title })),
        ] });
      }
      if (controls.duration !== undefined) {
        const max = controls.duration;
        const field = 'position:' + i;
        actionDraftKeys[field] = identity + ':position:' + max;
        values[field] = Math.min(max, Math.floor(current ?? 0));
        sections.push({ id: 'seekTo:' + i, title: tr('Playback position') + ' · ' + title, fields: [
          { id: field, kind: 'number', label: tr('Position in seconds'), min: 0, max, required: true },
          action('seek:' + i, tr('Seek'), tr('Change playback position on {name}?', { name: title })),
        ] });
      }
      if (controls.selection) for (const kind of /** @type {const} */ (['audio', 'subtitle'])) {
        const audio = kind === 'audio';
        const options = controls.selection.tracks.filter(track => track.kind === kind).map(track => ({
          value: String(track.index), label: line([tr.number(track.index), track.title, track.language, track.codec, track.channelLayout]),
        }));
        if (!options.length) continue;
        if (!audio) options.unshift({ value: '-1', label: tr('Subtitles off') });
        const field = kind + 'Track:' + i;
        const selected = controls.selection[kind];
        actionDraftKeys[field] = identity + ':' + kind + ':' + (selected ?? 'unknown');
        values[field] = selected === undefined ? null : String(selected);
        const label = tr(audio ? 'Audio track' : 'Subtitles');
        sections.push({ id: kind + 'Selection:' + i, title: label + ' · ' + title, fields: [
          { id: field, kind: 'select', label, options, required: true },
          action((audio ? 'setAudioTrack:' : 'setSubtitleTrack:') + i, tr(audio ? 'Switch audio track' : 'Switch subtitles'),
            tr(audio ? 'Change the audio track on {name}?' : 'Change subtitles on {name}?', { name: title })),
        ] });
      }
      if (controls.setVolume) {
        const field = 'volume:' + i;
        actionDraftKeys[field] = identity + ':volume:' + (controls.volume ?? 'unknown');
        values[field] = controls.volume ?? null;
        sections.push({ id: 'level:' + i, title: tr('Volume') + ' · ' + title, fields: [
          { id: field, kind: 'number', label: tr('Volume') + ' (%)', min: 0, max: 100, step: 1, required: true },
          action('setVolume:' + i, tr('Set volume'), tr('Change the volume on {name}?', { name: title })),
        ] });
      } else {
        if (controls.down) fields.push(action('volumeDown:' + i, tr('Volume down'), tr('Change the volume on {name}?', { name: title })));
        if (controls.up) fields.push(action('volumeUp:' + i, tr('Volume up'), tr('Change the volume on {name}?', { name: title })));
      }
      if (controls.mute) {
        const label = controls.muted === undefined ? 'Toggle mute' : controls.muted ? 'Unmute' : 'Mute';
        fields.push(action('mute:' + i, tr(label), tr('Change the mute setting on {name}?', { name: title })));
      }
      if (controls.notify) {
        for (const [field, initial] of Object.entries({ messageTitle: '', message: '', messageSeconds: 0 })) {
          actionDraftKeys[field + ':' + i] = identity + ':' + field;
          values[field + ':' + i] = initial;
        }
        sections.push({ id: 'send:' + i, title: tr('Message') + ' · ' + title, fields: [
          { id: 'messageTitle:' + i, kind: 'text', label: tr('Message title') },
          { id: 'message:' + i, kind: 'text', label: tr('Message'), multiline: true, required: true },
          { id: 'messageSeconds:' + i, kind: 'number', label: tr('Display time in seconds'),
            description: tr('Use 0 to keep the message open until dismissed.'), min: 0, max: 2147483, step: 1, required: true },
          action('notify:' + i, tr('Send message'), tr('Display this message on {name}?', { name: title })),
        ] });
      }
    }
    sessionKeys = visible;
    identities = next;
    const pages = viewers.links(rows, permitted);
    return { ...state('sessions', tr('Sessions'), sections, values, rows.map(row => ({ identity: sessionIdentity(row),
      permitted: permitted.has(row.Id), controls: sessionControls(row) }))), actionDraftKeys, ...(pages.length && { pages }) };
  }

  /** @param {string} id @param {Snapshot} inputs @param {Snapshot} baseline @param {() => unknown} check
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(id, inputs, baseline, check) {
    if (!/^[A-Za-z]+:(?:0|[1-9]\d*)$/.test(id) || !Array.isArray(baseline.targets)) throw Error('forbidden');
    const [command, index] = id.split(':');
    const prior = baseline.targets[Number(index)];
    if (!prior) throw Error('forbidden');
    if (typeof baseline.page === 'string' && (baseline.page === 'devices' || baseline.page.startsWith('device:'))
      && (command === 'removeDevice' || command === 'renameDevice')) {
      const { rows, ambiguous } = await devices();
      const current = rows.find(row => row.Id === prior.id);
      if (!current || ambiguous(current) || reported(current) !== prior.reported) throw Error('configuration-changed');
      const row = baseline.page === 'devices' ? current : await withOptions(current);
      if (JSON.stringify(deviceIdentity(row)) !== JSON.stringify(prior)) throw Error('configuration-changed');
      const query = new URLSearchParams({ id: row.Id });
      const write = deviceReview ? deviceReview.write(prior.revision) : request;
      if (command === 'removeDevice') {
        if (!removable(row)) throw Error('forbidden');
        check();
        await write((postDeletes ? 'Devices/Delete?' : 'Devices?') + query, { method: postDeletes ? 'POST' : 'DELETE' });
        return { outcome: 'completed', message: tr('Device removed.') };
      }
      const custom = inputs['name:' + index];
      if (typeof custom !== 'string') throw Error('forbidden');
      check();
      const name = custom.trim() || (deviceNames === 'options' ? '' : null);
      await write('Devices/Options?' + query, { method: 'POST', body: JSON.stringify({ CustomName: name }) });
      return { outcome: 'completed', message: tr('Device name saved.') };
    }
    if (baseline.page !== 'sessions' || !prior.permitted) throw Error('forbidden');
    const { rows, permitted } = await sessions();
    check();
    const { controls: before, identity: reviewed } = prior;
    const matches = rows.filter(row => row.Id === reviewed.id);
    const [row] = matches;
    if (matches.length !== 1 || !row || JSON.stringify(sessionIdentity(row)) !== JSON.stringify(reviewed)) throw Error('configuration-changed');
    if (!permitted.has(row.Id)) throw Error('forbidden');
    const controls = sessionControls(row);
    if (command === 'stats' || command === 'osd' || command === 'fullscreen') {
      if (!reviewed.item || !before.screen[command] || Object.keys(inputs).length) throw Error('forbidden');
      const name = controls.screen[command];
      if (!name || name !== before.screen[command]) throw Error('configuration-changed');
      await request('Sessions/' + encodeURIComponent(row.Id) + '/Command', {
        method: 'POST', body: JSON.stringify({ Name: name }),
      });
      return { outcome: 'completed', message: tr('Playback command sent.') };
    }
    if (command === 'previous' || command === 'next' || command === 'setRepeat' || command === 'shuffle') {
      if (!reviewed.item || !before.order?.controls.queueControls) throw Error('forbidden');
      if (!controls.order || JSON.stringify(before.order) !== JSON.stringify(controls.order)) throw Error('configuration-changed');
      const order = controls.order.controls;
      const field = 'repeatMode:' + index;
      if (Object.keys(inputs).some(key => command !== 'setRepeat' || key !== field)) throw Error('forbidden');
      if (command === 'previous' || command === 'next') {
        if (!canNavigate(order, command)) throw Error('forbidden');
        await request(playstatePath(row.Id, command), { method: 'POST' });
      } else {
        let payload;
        if (command === 'shuffle') payload = modePayload(order, { type: 'shuffle', enabled: !order.shuffled }, orderField);
        else {
          const mode = inputs[field];
          if (mode !== 'none' && mode !== 'one' && mode !== 'all') throw Error('invalid-setting');
          payload = modePayload(order, { type: 'repeat', mode }, orderField);
        }
        await request('Sessions/' + encodeURIComponent(row.Id) + '/Command', { method: 'POST', body: JSON.stringify(payload) });
      }
      return { outcome: 'completed', message: tr('Playback command sent.') };
    }
    if (command === 'notify' && before.notify && controls.notify) {
      const message = inputs['message:' + index];
      const title = inputs['messageTitle:' + index] ?? '';
      const duration = inputs['messageSeconds:' + index] ?? 0;
      if (typeof message !== 'string' || !message.trim() || message.trim().length > 4096 ||
          typeof title !== 'string' || title.trim().length > 256 || typeof duration !== 'number' ||
          !Number.isSafeInteger(duration) || duration < 0 || duration > 2147483) throw Error('invalid-setting');
      await request('Sessions/' + encodeURIComponent(row.Id) + '/Message', { method: 'POST', body: JSON.stringify({
        Text: message.trim(), ...title.trim() && { Header: title.trim() }, ...duration && { TimeoutMs: duration * 1000 },
      }) });
      return { outcome: 'completed', message: tr('Message sent.') };
    }
    if (command === 'seek' && before.duration && controls.duration) {
      const position = inputs['position:' + index];
      if (before.duration !== controls.duration) throw Error('configuration-changed');
      if (typeof position !== 'number' || !Number.isFinite(position) || position < 0 || position > controls.duration) throw Error('invalid-setting');
      await request(seekPath(row.Id, position, controls.duration), { method: 'POST' });
      return { outcome: 'completed', message: tr('Playback command sent.') };
    }
    if (command === 'setAudioTrack' || command === 'setSubtitleTrack') {
      const audio = command === 'setAudioTrack';
      const kind = audio ? 'audio' : 'subtitle';
      const selection = controls.selection;
      if (!reviewed.item || !before.selection || !selection?.tracks.some(track => track.kind === kind)) throw Error('forbidden');
      if (JSON.stringify(before.selection) !== JSON.stringify(selection)) throw Error('configuration-changed');
      const field = kind + 'Track:' + index;
      if (Object.keys(inputs).some(key => key !== field)) throw Error('forbidden');
      const value = inputs[field];
      if (typeof value !== 'string' || !/^(?:-1|0|[1-9]\d{0,9})$/.test(value)) throw Error('invalid-setting');
      const payload = trackPayload(selection.tracks, { type: audio ? 'audio-track' : 'subtitle-track', index: Number(value) });
      await request('Sessions/' + encodeURIComponent(row.Id) + '/Command', { method: 'POST', body: JSON.stringify(payload) });
      return { outcome: 'completed', message: tr('Playback command sent.') };
    }
    if (command === 'setVolume' || command === 'volumeUp' || command === 'volumeDown' || command === 'mute') {
      let payload;
      if (command === 'mute' && before.mute && controls.mute) {
        if (before.mute !== controls.mute || before.muted !== controls.muted) throw Error('configuration-changed');
        payload = soundPayload(controls, { type: controls.mute });
      } else if (command === 'setVolume' && before.setVolume && controls.setVolume) {
        const volume = inputs['volume:' + index];
        if (before.volume !== controls.volume) throw Error('configuration-changed');
        if (typeof volume !== 'number') throw Error('invalid-setting');
        payload = soundPayload(controls, { type: 'volume', level: volume });
      } else if (command === 'volumeUp' && !before.setVolume && !controls.setVolume && before.up && controls.up) {
        payload = soundPayload(controls, { type: 'volume-up' });
      } else if (command === 'volumeDown' && !before.setVolume && !controls.setVolume && before.down && controls.down) {
        payload = soundPayload(controls, { type: 'volume-down' });
      } else throw Error('forbidden');
      await request('Sessions/' + encodeURIComponent(row.Id) + '/Command', { method: 'POST', body: JSON.stringify(payload) });
      return { outcome: 'completed', message: tr('Playback command sent.') };
    }
    if (!reviewed.item || (command !== 'stop' && command !== 'resume' && command !== 'pause')
      || (command === 'pause' && reviewed.paused) || (command === 'resume' && !reviewed.paused)) throw Error('forbidden');
    await request(playstatePath(row.Id, command), { method: 'POST' });
    return { outcome: 'completed', message: tr('Playback command sent.') };
  }

  return { devicePage, sessionPage, viewers, act };
}
