import type { SourceSession, SourceVfsEntry, SourceVfsVideo } from '@mediamanager/plugin-sdk';
import { companionOwner, companionStem } from '../../plugin-sdk/src/companion-names.ts';

type Video = {
  file: SourceVfsEntry;
  audio: SourceVfsEntry[];
  subtitles: { file: SourceVfsEntry; data?: SourceVfsEntry }[];
  comments: SourceVfsEntry[];
  artwork: SourceVfsEntry[];
};
type DirectorySession = Required<Pick<SourceSession, 'listDirectory' | 'selectVfsVideo'>>;
type Crumb = Pick<SourceVfsEntry, 'name' | 'path'>;
type Listing = { entry: SourceVfsEntry; video?: SourceVfsVideo }[];
type Snapshot = { revision: string; trail: Crumb[]; listing: Listing };
export type DirectoryTarget = { revision: string } & ({ directory: number } | { ancestor: number });
export interface MediaDirectory {
  revision: string;
  trail: string[];
  entries: {
    name: string;
    kind: 'directory' | 'file' | 'video';
    size?: number;
    modifiedAt?: string;
    companions?: { audio: string[]; subtitles: string[]; comments: string[]; artwork: string[] };
  }[];
}

const videoName = /\.(mp4|m4v|mov|mkv|webm|avi|flv|m2?ts|ts|mpg|mpeg|vob|ogv|ssif|wmv|3gp)$/i;
const audioName = /\.(mka|flac|dts)$/i;
const subtitleName = /\.(vtt|srt|ttml|dfxp|smi|sami|ass|ssa|sup|mks|idx|sub)$/i;
const artworkName = /\.(jpe?g|png|webp|avif)$/i;
const commentName = /\.xml$/i;
const byName = (a: SourceVfsEntry, b: SourceVfsEntry) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1;
const named = (entry: SourceVfsEntry) => entry.name;

function checkedEntry(parent: string, value: SourceVfsEntry, seen: Set<string>) {
  const { path, name, kind, size, modifiedAt, mimeType, revision } = value ?? {};
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\/\\\0-\x1f\x7f]/u.test(name)
    || path !== (parent === '/' ? '/' : parent + '/') + name || seen.has(path)
    || kind !== 'file' && kind !== 'directory'
    || size !== undefined && (!Number.isSafeInteger(size) || size < 0)
    || [modifiedAt, mimeType, revision].some(field => field !== undefined && typeof field !== 'string')) throw Error('response');
  seen.add(path);
  // Never copy provider-private fields into the UI or a later grant.
  return { path, name, kind, size, modifiedAt, mimeType, revision };
}

/** Match before sorting, filtering or paging. Never guess between two
 * editions with identical normalized stems, even for an exact match. */
export function mediaListing(parent: string, entries: readonly SourceVfsEntry[]): Listing {
  if (!Array.isArray(entries)) throw Error('response');
  const seen = new Set<string>();
  const rows: Listing = entries.map(value => ({ entry: checkedEntry(parent, value, seen) }));
  const owners = new Map<string, Video | null>();
  const dvd = new Map<string, { index?: SourceVfsEntry; data?: SourceVfsEntry; ambiguous?: boolean }>();
  const videos: Video[] = [];
  for (const row of rows) {
    const { entry } = row;
    if (entry.kind === 'directory') continue;
    const stem = companionStem(entry.name);
    if (/\.(idx|sub)$/i.test(entry.name)) {
      const pair = dvd.get(stem) ?? {};
      const part = /\.idx$/i.test(entry.name) ? 'index' : 'data';
      if (pair[part]) pair.ambiguous = true;
      pair[part] = entry;
      dvd.set(stem, pair);
    } else if (videoName.test(entry.name) || /^video\//i.test(entry.mimeType ?? '') &&
      ![audioName, subtitleName, commentName, artworkName].some(regex => regex.test(entry.name))) {
      const video: Video = { file: entry, audio: [], subtitles: [], comments: [], artwork: [] };
      row.video = video;
      videos.push(video);
      owners.set(stem, owners.has(stem) ? null : video);
    }
  }
  for (const { entry, video } of rows) {
    if (video || entry.kind === 'directory') continue;
    const { name } = entry, stem = companionStem(name);
    const picture = artworkName.test(name);
    const key = picture && !owners.has(stem) ? stem.replace(/-(?:poster|cover|folder)$/i, '') : stem;
    const owner = companionOwner(key, owners);
    const target = owners.has(owner) ? owners.get(owner) : picture && videos.length === 1 && /^(poster|cover|folder)$/i.test(key)
      ? videos[0] : undefined;
    if (!target) continue;
    if (audioName.test(name)) target.audio.push(entry);
    else if (commentName.test(name)) target.comments.push(entry);
    else if (picture && (key === owner || /\.(poster|cover|folder)$/i.test(key))) target.artwork.push(entry);
    else if (/\.idx$/i.test(name)) {
      const pair = dvd.get(stem);
      if (pair?.data && !pair.ambiguous) target.subtitles.push({ file: entry, data: pair.data });
    } else if (subtitleName.test(name) && !/\.sub$/i.test(name)) target.subtitles.push({ file: entry });
  }
  for (const video of videos) {
    for (const list of [video.audio, video.comments, video.artwork]) list.sort(byName);
    video.subtitles.sort((a, b) => byName(a.file, b.file));
  }
  return rows;
}

function project({ revision, trail, listing }: Snapshot): MediaDirectory {
  return { revision, trail: trail.map(namedCrumb => namedCrumb.name), entries: listing.map(({ entry, video }) => ({
    name: entry.name, kind: video ? 'video' : entry.kind, size: entry.size, modifiedAt: entry.modifiedAt,
    ...video && { companions: { audio: video.audio.map(named), subtitles: video.subtitles.map(caption => caption.file.name),
      comments: video.comments.map(named), artwork: video.artwork.map(named) } },
  })) };
}

/** UI commands name a position in one authorized snapshot, never a path.
 * The session owns further access checks and the lifetime of playback IDs. */
export function mediaDirectories(createId: () => string) {
  const browsing = new Map<string, { snapshot?: Snapshot; active?: AbortController }>();
  function revoke(slotId: string) {
    const previous = browsing.get(slotId);
    browsing.delete(slotId);
    previous?.active?.abort();
  }
  function begin(slotId: string, revision?: string) {
    const previous = browsing.get(slotId);
    if (revision !== undefined && (!previous?.snapshot || revision !== previous.snapshot.revision)) throw Error('configuration-changed');
    previous?.active?.abort();
    const active = new AbortController();
    const state = { active, snapshot: previous?.snapshot };
    browsing.set(slotId, state);
    function check() {
      if (active.signal.aborted || browsing.get(slotId) !== state) throw Error('configuration-changed');
    }
    return { state, check, signal: active.signal };
  }
  return {
    revoke,
    clear() { for (const key of browsing.keys()) revoke(key); },
    async browse(session: DirectorySession, slotId: string, target?: DirectoryTarget) {
      const { state, check, signal } = begin(slotId, target?.revision);
      let trail: Crumb[] = [{ path: '/', name: '/' }];
      if (target) {
        const previous = state.snapshot;
        if (!previous || !target.revision) throw Error('forbidden');
        if ('directory' in target) {
          const entry = previous.listing[target.directory]?.entry;
          if (!Number.isSafeInteger(target.directory) || entry?.kind !== 'directory') throw Error('forbidden');
          trail = [...previous.trail, { path: entry.path, name: entry.name }];
        } else {
          if (!Number.isSafeInteger(target.ancestor) || !previous.trail[target.ancestor]) throw Error('forbidden');
          trail = previous.trail.slice(0, target.ancestor + 1);
        }
      }
      const path = trail[trail.length - 1]!.path;
      const entries = await session.listDirectory(path, signal);
      check();
      const snapshot = { trail, listing: mediaListing(path, entries), revision: createId() };
      state.snapshot = snapshot;
      return project(snapshot);
    },
    async select<T>(session: DirectorySession, slotId: string, revision: string, index: number, detail: (id: string) => Promise<T>) {
      const { state, check, signal } = begin(slotId, revision);
      const snapshot = state.snapshot, selected = snapshot?.listing[index]?.video;
      if (!revision || !Number.isSafeInteger(index) || !snapshot || !selected) throw Error('forbidden');
      const path = snapshot.trail[snapshot.trail.length - 1]!.path;
      const entries = await session.listDirectory(path, signal);
      check();
      const current = mediaListing(path, entries).find(row => row.entry.path === selected.file.path)?.video;
      if (!current || JSON.stringify(current) !== JSON.stringify(selected)) throw Error('configuration-changed');
      const id = await session.selectVfsVideo(current, signal);
      check();
      if (typeof id !== 'string' || !id.trim() || /[\u0000-\u001f]/u.test(id)) throw Error('response');
      const result = await detail(id);
      check();
      return result;
    },
  };
}
