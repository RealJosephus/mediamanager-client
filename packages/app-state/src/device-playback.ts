import { useEffect, useRef, useState } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import { validRemoteText, type SourceRemoteInput, type SourceRemoteKey } from '@mediamanager/plugin-sdk';
export { validRemoteText };
import type { createLibraryHub, DeviceItem, DeviceQueueEdit, DeviceTransport, LibraryMovie, PlaybackDevice, ReviewedDeviceQueue } from './library.ts';
import type { VideoPlaylist } from './home.ts';
import type { Preselection } from './video.ts';

export type PlaybackController = Pick<ReturnType<typeof createLibraryHub>,
  'playbackDevices' | 'playOnDevice' | 'previewOnDevice' | 'enqueueOnDevice' | 'controlDevice' | 'readDeviceQueue' | 'editDeviceQueue'>;
type DeviceSelection = DeviceItem & {
  preparePlaylist?(current: () => boolean, signal?: AbortSignal): Promise<VideoPlaylist | undefined>;
  /** A track can be sent independently of its album or queue. */
  allowIndividualPlayback?: boolean;
};
export type DeviceMedia = DeviceSelection & Pick<LibraryMovie, 'title'>;
type Request = DeviceTransport | SourceRemoteInput | number | 'next' | 'last' | 'playlist' | 'preview';
type QueueRequest = { type: 'queue-edit'; review: ReviewedDeviceQueue; edit: DeviceQueueEdit };
type Playing = NonNullable<PlaybackDevice['playing']>;
const nextRepeat = { none: 'all', all: 'one', one: 'none' } as const;

export const remoteKeyLabels = {
  up: 'library:castKeyUp', down: 'library:castKeyDown', left: 'library:castKeyLeft', right: 'library:castKeyRight',
  select: 'library:castKeySelect', back: 'library:castKeyBack', home: 'library:castKeyHome', settings: 'library:castKeySettings',
  search: 'library:castKeySearch', 'page-up': 'library:castKeyPageUp', 'page-down': 'library:castKeyPageDown',
  'previous-letter': 'library:castKeyPreviousLetter', 'next-letter': 'library:castKeyNextLetter', context: 'library:castKeyContext',
  osd: 'library:castKeyOsd', 'osd-menu': 'library:castKeyOsdMenu', stats: 'library:castKeyStats',
  fullscreen: 'library:castKeyFullscreen', guide: 'library:castKeyGuide',
  'channel-up': 'library:castKeyChannelUp', 'channel-down': 'library:castKeyChannelDown',
} as const satisfies Record<SourceRemoteKey, string>;

export function volumeStep(sound: NonNullable<Playing['sound']>, up: boolean): DeviceTransport | undefined {
  const { volume } = sound;
  if (volume === (up ? 100 : 0)) return;
  if (up ? sound.up : sound.down) return { type: up ? 'volume-up' : 'volume-down' };
  if (sound.setVolume && volume !== undefined) return { type: 'volume', level: Math.min(100, Math.max(0, volume + (up ? 5 : -5))) };
}

export function deviceQueue(current: Playing) {
  if (!current.revision || !current.queueControls) return;
  const { queue, repeat } = current;
  return {
    navigate: !queue || queue.length > 1,
    previous: !queue || queue.index > 0,
    next: !queue || queue.index < queue.length - 1 || repeat === 'all' || repeat === 'one',
    repeat: repeat && nextRepeat[repeat],
  };
}

export async function sendPlaybackRequest(client: PlaybackController, movie: DeviceSelection, tracks: Preselection,
  device: PlaybackDevice, command: Request, active: () => boolean = () => true, signal?: AbortSignal) {
  const slotId = movie.slotId;
  if (!slotId || device.slotId !== slotId) throw Error('forbidden');
  const target = { slotId, id: device.id };
  const item = { id: movie.id, slotId, ...movie.media && { media: movie.media } };
  if (command === 'playlist') {
    if (!active() || signal?.aborted) return;
    const playlist = await movie.preparePlaylist?.(active, signal);
    if (!active() || signal?.aborted) return;
    if (!playlist) throw Error('configuration-changed');
    await client.playOnDevice(target, { ...item, versionId: movie.versionId }, 0, tracks, playlist);
    return;
  }
  if (movie.preparePlaylist && !movie.allowIndividualPlayback && typeof command !== 'object') throw Error('configuration-changed');
  if (command === 'preview') {
    if (device.playing || !device.canPreview) throw Error('configuration-changed');
    await client.previewOnDevice(target, item);
    return;
  }
  if (typeof command === 'number') {
    await client.playOnDevice(target, { ...item, versionId: movie.versionId }, command, tracks);
    return;
  }
  if (typeof command === 'object' && (command.type === 'remote-key' || command.type === 'remote-text')) {
    const remote = device.remote;
    if (!active() || !remote?.revision || !(command.type === 'remote-key'
      ? remote.keys.includes(command.key) : remote.text === true && validRemoteText(command.text))) throw Error('configuration-changed');
    await client.controlDevice({ ...target, revision: remote.revision }, command);
    return;
  }
  const current = device.playing;
  if (!current) throw Error('configuration-changed');
  if (typeof command === 'string') {
    if (!current.revision || !current.queueControls) throw Error('configuration-changed');
    await client.enqueueOnDevice({ ...target, revision: current.revision }, item, command);
    return;
  }
  await client.controlDevice({ ...target, revision: current.revision }, command);
}

/** Poll only while the panel is visible. A send supersedes any older read,
 * and its receipt never substitutes for the receiver's reported state. */
export function usePlaybackDevices(client: PlaybackController, movie: DeviceMedia, tracks: Preselection,
  visible: boolean, beforeUpdate?: () => void) {
  const t = useMessages(), slot = movie.slotId, media = movie.media;
  const [devices, update] = useState<PlaybackDevice[]>();
  const [expanded, expand] = useState<string>();
  const [queue, setQueue] = useState<ReviewedDeviceQueue>();
  const [queueFailed, queueError] = useState(false);
  const selected = useRef<string | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failed, fail] = useState(false);
  const [notice, setNotice] = useState<{ sent: string } | 'error' | 'changed'>();
  const generation = useRef(0);
  const sending = useRef(false);
  const playlistRead = useRef<AbortController>(undefined);
  useEffect(() => {
    if (!visible) playlistRead.current?.abort();
  }, [visible]);
  const readNow = useRef<((manual: boolean) => void) | null>(null);
  const prepare = useRef(beforeUpdate);
  prepare.current = beforeUpdate;

  useEffect(() => {
    if (!notice || typeof notice === 'string') return;
    const timer = setTimeout(() => setNotice(undefined), 3500);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    update(undefined);
    selected.current = undefined;
    expand(undefined);
    setQueue(undefined);
    queueError(false);
    setNotice(undefined);
    fail(false);
    setBusy(false);
    sending.current = false;
    return () => { ++generation.current; playlistRead.current?.abort(); };
  }, [client, slot]);

  useEffect(() => {
    setRefreshing(true);
    if (!visible || !slot) return;
    const slotId = slot;
    let active = true;
    let reading: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read(manual: boolean) {
      if (!active || sending.current) return;
      if (manual) {
        setNotice(undefined);
        setRefreshing(true);
      }
      const request = generation.current;
      if (reading === request) return;
      clearTimeout(timer);
      reading = request;
      try {
        const values = await client.playbackDevices(slotId, media);
        if (!active || generation.current !== request) return;
        const device = values.find(row => row.id === selected.current && row.canReviewQueue);
        let review: ReviewedDeviceQueue | undefined;
        let unavailable = false;
        if (device) {
          try { review = await client.readDeviceQueue(device); }
          catch { unavailable = true; }
        }
        if (active && generation.current === request) {
          prepare.current?.();
          if (!device) {
            selected.current = undefined;
            expand(undefined);
          }
          queueError(unavailable);
          setQueue(review);
          update(values);
          fail(false);
        }
      } catch {
        if (active && generation.current === request) { fail(true); setQueue(undefined); }
      } finally {
        if (reading === request) reading = undefined;
        if (active && generation.current === request) {
          setRefreshing(false);
          timer = setTimeout(() => void read(false), 5000);
        }
      }
    }
    readNow.current = read;
    void read(false);
    return () => { active = false; readNow.current = null; clearTimeout(timer); };
  }, [client, slot, media, visible]);

  const pending = busy || refreshing || failed || !visible;
  function toggleQueue(device: PlaybackDevice) {
    if (pending || sending.current || !device.canReviewQueue || !devices?.includes(device)) return;
    selected.current = selected.current === device.id ? undefined : device.id;
    expand(selected.current);
    queueError(false);
    setQueue(undefined);
    ++generation.current;
    void readNow.current?.(true);
  }
  async function send(device: PlaybackDevice, command: Request | QueueRequest) {
    if (pending || sending.current || !devices?.includes(device)) return;
    sending.current = true;
    const request = ++generation.current;
    const read = command === 'playlist' ? new AbortController() : undefined;
    playlistRead.current = read;
    setBusy(true);
    setNotice(undefined);
    try {
      if (typeof command === 'object' && command.type === 'queue-edit') {
        const { review, edit } = command;
        if (review !== queue || selected.current !== device.id || review.slotId !== slot ||
            review.deviceId !== device.id || review.deviceRevision !== device.playing?.revision) throw Error('configuration-changed');
        await client.editDeviceQueue(review, edit);
      } else await sendPlaybackRequest(client, movie, tracks, device, command, () => request === generation.current, read?.signal);
      if (request === generation.current && !read?.signal.aborted) setNotice({ sent: device.name });
    } catch (reason) {
      if (request === generation.current && !read?.signal.aborted) setNotice(reason instanceof Error &&
        reason.message === 'configuration-changed' ? 'changed' : 'error');
    } finally {
      if (playlistRead.current === read) playlistRead.current = undefined;
      if (request === generation.current) {
        sending.current = false;
        setBusy(false);
        if (selected.current) setRefreshing(true);
        void readNow.current?.(false);
      }
    }
  }
  const error = !refreshing && (failed || typeof notice === 'string');
  const status = refreshing ? t('library:searchingDevices') : failed ? t('library:deviceRefresh') :
    notice === 'changed' ? t('catalog:listChanged') :
    notice === 'error' ? t('library:castError') : notice && t('library:requestSent', { name: notice.sent });
  return { devices, refreshing, busy, pending, failed, error, status, send, refresh: () => readNow.current?.(true),
    expanded, toggleQueue, queue, queueFailed };
}

export type DeviceQueueProps = {
  queue: ReviewedDeviceQueue;
  pending: boolean;
  submit(edit: DeviceQueueEdit): void;
};

/** A confirmation belongs to the reviewed occurrence, not the row at that
 * index after the next device refresh. Reuse it across clock-only updates. */
export function useDeviceQueue({ queue, pending, submit }: DeviceQueueProps) {
  const t = useMessages();
  const size = 8;
  const pageOf = (index: number) => Math.floor(index / size);
  const [page, changePage] = useState(() => pageOf(queue.index));
  const [prompt, confirm] = useState<{ revision: string; edit: DeviceQueueEdit; index: number;
    warning: 'library:castRemoveLast' | 'library:castRemoveCurrent' | 'library:castQueueRestart' }>();
  const count = queue.entries.length;
  const pages = Math.ceil(count / size);
  const visible = Math.min(page, pages - 1);
  const offset = visible * size;
  const active = prompt?.revision === queue.revision ? prompt : undefined;
  useEffect(() => { confirm(undefined); }, [queue.deviceRevision, queue.revision]);
  function show(next: number) {
    if (pending || next < 0 || next >= pages) return;
    confirm(undefined);
    changePage(next);
  }
  function act(index: number, edit: DeviceQueueEdit) {
    if (pending) return;
    const warning = edit.type === 'remove-entries'
      ? index === queue.index ? count === 1 ? 'library:castRemoveLast' : 'library:castRemoveCurrent' : undefined
      : (edit.type === 'select-entry' ? queue.select : queue.move) === 'restart' ? 'library:castQueueRestart' : undefined;
    if (warning) { confirm({ revision: queue.revision, edit, index, warning }); return; }
    confirm(undefined);
    submit(edit);
  }
  const rows = queue.entries.slice(offset, offset + size).map(({ queueId, title }, i) => {
    const index = offset + i;
    const current = queue.index === index;
    return {
      index, current, title, label: t('library:groupQueueItem', { number: index + 1 }),
      select: queue.select && (() => act(index, { type: 'select-entry', queueId })),
      up: queue.move && index > 0 && (() => act(index, { type: 'move-entry', queueId, index: index - 1 })),
      down: queue.move && index < count - 1 && (() => act(index, { type: 'move-entry', queueId, index: index + 1 })),
      remove: queue.remove && (() => act(index, { type: 'remove-entries', queueIds: [queueId] })),
      prompt: active?.index === index && {
        warning: t(active.warning), cancel: () => confirm(undefined),
        label: t(active.edit.type === 'remove-entries' ? 'library:removeTrack' : 'library:startOver'),
        accept: () => { if (!pending) { confirm(undefined); submit(active.edit); } },
      },
    };
  });
  return { rows, page: visible, pages, show, current: pageOf(queue.index) };
}
