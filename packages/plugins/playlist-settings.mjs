// @ts-check
import { strongETag } from './media-browser-configuration.mjs';
import { checkedId, key, record, validId } from './presentation-cards.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourcePlaylistSettings} Settings */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePlaylistSettingsChange} Change */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePlaylistRecipient} Recipient */
/** @typedef {'members' | 'document' | 'conditional'} SettingsMode */
/** @typedef {Record<string, any>} Row */
/** @typedef {{UserId: string; CanEdit: boolean}} Share */
/** @typedef {{settings: Settings; shares?: Share[]}} Snapshot */

/** @param {unknown} value */
function identity(value) { return checkedId(key(checkedId(value))); }

/** @param {unknown} value */
function shares(value) {
  if (!Array.isArray(value)) throw new Error('response');
  return value.map(raw => {
    const { UserId, CanEdit } = record(raw);
    if (typeof CanEdit !== 'boolean') throw new Error('response');
    return { UserId: checkedId(UserId), CanEdit };
  });
}

/** @param {Share[]} a @param {Share[]} b */
function sameShares(a, b) {
  return a.length === b.length && a.every((grant, index) => {
    const other = b[index];
    return other && identity(grant.UserId) === identity(other.UserId) && grant.CanEdit === other.CanEdit;
  });
}

/** @param {unknown} directory @param {Share[]} grants @param {string} self */
function recipients(directory, grants, self) {
  if (!Array.isArray(directory)) throw new Error('response');
  /** @type {Map<string, Recipient>} */
  const result = new Map();
  // Unlisted, disabled or deleted recipients must never disappear as a side
  // effect of saving another grant. Keep them unnamed and revocable.
  for (const grant of grants) {
    const id = identity(grant.UserId);
    if (id !== self && result.get(id)?.access !== 'edit') result.set(id, { id, access: grant.CanEdit ? 'edit' : 'read' });
  }
  const seen = new Set();
  for (const raw of directory) {
    const { Id, Name, Policy } = record(raw);
    const id = identity(Id);
    if (seen.has(id)) throw new Error('response');
    seen.add(id);
    if (id === self || Policy?.IsDisabled === true) continue;
    if (typeof Name !== 'string' || !Name.trim()) throw new Error('response');
    result.set(id, { id, name: Name, access: result.get(id)?.access ?? 'none' });
  }
  return [...result.values()];
}

/** @param {{userId: string; mode: SettingsMode; listId: string; item: Row; base: string;
 *  read(path: string): Promise<Response>}} input
 * @returns {Promise<Snapshot>} */
export async function readSettings({ userId, mode, listId, item, base, read }) {
  const title = typeof item.Name === 'string' && item.Name.trim();
  if (!title) throw new Error('response');
  /** @type {Settings} */
  const settings = { id: listId, title };
  let document;
  if (mode !== 'members') {
    const response = await read(base);
    if (mode === 'conditional') settings.revision = strongETag(response);
    document = record(await response.json());
  }
  if (mode !== 'conditional' && validId(item.Etag)) settings.revision = item.Etag;

  // The self grant permits renaming. Only the owner can enumerate shares.
  let response;
  try { response = await read(base + '/Users'); }
  catch (error) {
    if (/** @type {{status?: number}} */ (error)?.status === 403) return { settings };
    throw error;
  }
  const grants = shares(await response.json());
  if (document) {
    if (typeof document.OpenAccess !== 'boolean') throw new Error('response');
    if (!sameShares(grants, shares(document.Shares))) throw new Error('configuration-changed');
    settings.public = document.OpenAccess;
  }
  // IsHidden controls anonymous sign-in tiles. Use the authenticated
  // directory that the server exposes to this owner, never Users/Public.
  const directory = await (await read('Users?IsDisabled=false')).json();
  settings.recipients = recipients(directory, grants, identity(userId));
  return { settings, shares: grants };
}

/** @param {Settings} expected @param {Settings} current */
function unchanged(expected, current) {
  if (expected.title !== current.title || expected.revision !== current.revision || expected.id !== current.id
    || expected.public !== current.public || expected.recipients?.length !== current.recipients?.length) return false;
  const before = new Map(expected.recipients?.map(person => [person.id, person]));
  return current.recipients?.every(({ id, name, access }) => {
    const person = before.get(id);
    return person?.access === access && person.name === name;
  }) ?? true;
}

/** @param {Snapshot} snapshot @param {Change} change @param {SettingsMode} mode */
export function settingsUpdate(snapshot, change, mode) {
  const { settings } = snapshot;
  if (!unchanged(change.expected, settings)) throw new Error('configuration-changed');
  /** @type {{Name?: string; IsPublic?: boolean; Users?: Share[]}} */
  const body = {};
  if (change.name !== undefined) {
    if (typeof change.name !== 'string' || !change.name.trim() || /[\x00-\x1f]/.test(change.name)) throw new Error('response');
    if (change.name.trim() !== settings.title) body.Name = change.name.trim();
  }
  if (change.public !== undefined) {
    if (settings.public === undefined || typeof change.public !== 'boolean') throw new Error('forbidden');
    if (change.public !== settings.public) body.IsPublic = change.public;
  }
  let after = snapshot.shares ?? [];
  if (change.permissions !== undefined) {
    if (!Array.isArray(change.permissions) || !snapshot.shares || !settings.recipients) throw new Error('forbidden');
    const known = new Map(settings.recipients.map(person => [person.id, person]));
    const replace = new Set();
    /** @type {Share[]} */
    const additions = [];
    for (const { id, access } of change.permissions) {
      const current = known.get(id);
      if (!current || !['none', 'read', 'edit'].includes(access)) throw new Error('forbidden');
      known.delete(id);
      if (current.access === access) continue;
      replace.add(id);
      if (access !== 'none') {
        if (!current.name) throw new Error('forbidden');
        additions.push({ UserId: current.id, CanEdit: access === 'edit' });
      }
    }
    // Native playlists may contain multiple grants for one account. Preserve
    // every untouched entry in order. A revocation must remove all copies.
    if (replace.size) {
      after = snapshot.shares.filter(row => !replace.has(identity(row.UserId))).concat(additions);
      body.Users = after;
    }
  }
  if (!Object.keys(body).length) throw new Error('response');
  return {
    // Omitting Ids is essential. Even [] would erase every entry, including
    // tracks the editor cannot see.
    init: { method: 'POST', body: JSON.stringify(body),
      headers: mode === 'conditional' ? { 'If-Match': requiredRevision(settings.revision) } : undefined },
    /** @param {Snapshot} saved */
    confirm(saved) {
      if (saved.settings.id !== settings.id || saved.settings.title !== (body.Name ?? settings.title)
        || saved.settings.public !== (body.IsPublic ?? settings.public)
        || (snapshot.shares ? !saved.shares || !sameShares(after, saved.shares) : !!saved.shares)) {
        throw new Error('configuration-changed');
      }
      return saved.settings;
    },
  };
}

/** @param {string | undefined} tag */
function requiredRevision(tag) {
  if (!tag) throw new Error('configuration-changed');
  return tag;
}
