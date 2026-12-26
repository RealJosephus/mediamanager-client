import { useEffect, useRef, useState } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import type { createLibraryHub, DeviceTransport, LibraryMovie, PlaybackDevice } from './library.ts';
import type { VideoPlaylist } from './home.ts';
import type { Preselection } from './video.ts';

export type PlaybackController = Pick<ReturnType<typeof createLibraryHub>,
  'playbackDevices' | 'playOnDevice' | 'enqueueOnDevice' | 'controlDevice'>;
type DeviceSelection = Pick<LibraryMovie, 'id' | 'versionId' | 'slotId'> & {
  preparePlaylist?(current: () => boolean): Promise<VideoPlaylist | undefined>;
};
export type DeviceMedia = DeviceSelection & Pick<LibraryMovie, 'title'>;
type Request = DeviceTransport | number | 'next' | 'last' | 'playlist';
type Playing = NonNullable<PlaybackDevice['playing']>;
const nextRepeat = { none: 'all', all: 'one', one: 'none' } as const;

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
  device: PlaybackDevice, command: Request, active: () => boolean = () => true) {
  const slotId = movie.slotId;
  if (!slotId || device.slotId !== slotId) throw Error('forbidden');
  const target = { slotId, id: device.id };
  if (command === 'playlist') {
    const playlist = await movie.preparePlaylist?.(active);
    if (!active()) return;
    if (!playlist) throw Error('configuration-changed');
    await client.playOnDevice(target, { id: movie.id, versionId: movie.versionId, slotId }, 0, tracks, playlist);
    return;
  }
  if (movie.preparePlaylist && typeof command !== 'object') throw Error('configuration-changed');
  if (typeof command === 'number') {
    await client.playOnDevice(target, { id: movie.id, versionId: movie.versionId, slotId }, command, tracks);
    return;
  }
  const current = device.playing;
  if (!current) throw Error('configuration-changed');
  if (typeof command === 'string') {
    if (!current.revision || !current.queueControls) throw Error('configuration-changed');
    await client.enqueueOnDevice({ ...target, revision: current.revision }, { id: movie.id, slotId }, command);
    return;
  }
  await client.controlDevice({ ...target, revision: current.revision }, command);
}

/** Poll only while the panel is visible. A send supersedes any older read,
 * and its receipt never substitutes for the receiver's reported state. */
export function usePlaybackDevices(client: PlaybackController, movie: DeviceMedia, tracks: Preselection,
  visible: boolean, beforeUpdate?: () => void) {
  const t = useMessages(), slot = movie.slotId;
  const [devices, update] = useState<PlaybackDevice[]>();
  const [refreshing, setRefreshing] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failed, fail] = useState(false);
  const [notice, setNotice] = useState<{ sent: string } | 'error' | 'changed'>();
  const generation = useRef(0);
  const sending = useRef(false);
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
    setNotice(undefined);
    fail(false);
    setBusy(false);
    sending.current = false;
    return () => { ++generation.current; };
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
        const values = await client.playbackDevices(slotId);
        if (active && generation.current === request) {
          prepare.current?.();
          update(values);
          fail(false);
        }
      } catch {
        if (active && generation.current === request) fail(true);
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
  }, [client, slot, visible]);

  const pending = busy || refreshing || failed || !visible;
  async function send(device: PlaybackDevice, command: Request) {
    if (pending || sending.current || !devices?.includes(device)) return;
    sending.current = true;
    const request = ++generation.current;
    setBusy(true);
    setNotice(undefined);
    try {
      await sendPlaybackRequest(client, movie, tracks, device, command, () => request === generation.current);
      if (request === generation.current) setNotice({ sent: device.name });
    } catch (reason) {
      if (request === generation.current) setNotice(command === 'playlist' && reason instanceof Error &&
        reason.message === 'configuration-changed' ? 'changed' : 'error');
    } finally {
      if (request === generation.current) {
        sending.current = false;
        setBusy(false);
        void readNow.current?.(false);
      }
    }
  }
  const error = !refreshing && (failed || typeof notice === 'string');
  const status = refreshing ? t('library:searchingDevices') : failed ? t('library:deviceRefresh') :
    notice === 'changed' ? t('catalog:listChanged') :
    notice === 'error' ? t('library:castError') : notice && t('library:requestSent', { name: notice.sent });
  return { devices, refreshing, busy, pending, failed, error, status, send, refresh: () => readNow.current?.(true) };
}
