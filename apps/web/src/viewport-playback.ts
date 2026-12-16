import type { ViewportPolicy } from '@mediamanager/host-core/web-viewport';
import type { LibraryPlayer } from './library-movie-player';
import { openNative } from './native-library-playback';
import type { nativeWebStage } from './native-stage';

type Stage = ReturnType<typeof nativeWebStage>;
type Policy = NonNullable<ViewportPolicy['playback']>;
type Rect = { x: number; y: number; width: number; height: number; viewport: number };
type Reply = { id: string; changes: Record<string, unknown>; bounds: Rect; statistics?: boolean; waiting?: boolean };
type Offer = { id: string; page: string; time: number; duration: number; title?: string;
  stream: { url: string; variants?: { url: string; label: string }[] } };

// The renderer is not trusted. Recreate only the supported fields and limit
// both audio and every video representation to the declared HTTPS CDNs.
export function siteMovie(value: Offer, policy: Policy) {
  const page = new URL(value.page);
  const hosts = policy.mediaHosts(page);
  function media(input: string) {
    if (typeof input !== 'string' || input.length > 32768) throw Error('Invalid video source');
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !hosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) throw Error('Unsupported media host');
    return url.href;
  }
  const variants = value.stream.variants;
  if (typeof value.page !== 'string' || value.page.length > 32768 || !Number.isFinite(value.time) || value.time < 0 ||
      !Number.isFinite(value.duration) || value.duration <= 0 || value.time > value.duration ||
      (variants !== undefined && (!Array.isArray(variants) || !variants.length || variants.length > 32))) throw Error('Invalid video');
  return {
    url: media(value.stream.url), title: typeof value.title === 'string' && value.title ? value.title.slice(0, 240) : page.host,
    startTime: value.time, startPaused: true, playMethod: 'DirectPlay' as const, hasAudio: true, audioIndices: [0],
    selectedQualityId: variants ? '0' : undefined,
    qualities: variants?.map((row, i) => ({ id: String(i), label: String(row.label).slice(0, 64),
      original: false, deliveryKind: 'preencoded' as const })),
    separateVideo: variants?.map((row, i) => ({ qualityId: String(i), url: media(row.url), extension: 'mp4' })),
  };
}

function rectangle(input: Rect) {
  const { x, y, width, height, viewport } = input;
  if (![x, y, width, height, viewport].every(n => Number.isFinite(n) && Math.abs(n) < 100000) ||
    width <= 0 || height <= 0 || viewport <= 0) throw Error('Invalid viewport');
  return { x, y, width, height, viewport };
}

async function apply(player: LibraryPlayer, changes: Reply['changes'], initial: boolean) {
  const { time, paused, rate, muted, volume, quality } = changes;
  if (typeof rate === 'number' || typeof muted === 'boolean' || typeof volume === 'number') {
    await player.levels?.update({
      ...(typeof rate === 'number' && { rate }), ...(typeof muted === 'boolean' && { muted }),
      ...(typeof volume === 'number' && { volume }),
    });
  }
  if (typeof quality === 'number' && Number.isInteger(quality)) await player.renditions?.select(String(quality));
  if (typeof time === 'number' && Number.isFinite(time) && time >= 0 && time <= player.state().duration &&
      (!initial || Math.abs(time - player.state().time) > .4)) await player.seek(time);
  if (paused === false) await player.play();
  if (paused === true && !initial) await player.pause();
}

export function viewportPlayback(stage: Stage, policy: Policy) {
  type Session = { tab: string; abort: AbortController; player?: LibraryPlayer; id?: string;
    pending?: Promise<void>; bounds?: string; failed?: boolean; metricsAt?: number };
  let current: Session | undefined;
  let timer: number | undefined;
  async function send<T>(tab: string, input: unknown): Promise<T | undefined> {
    const code = 'typeof ' + policy.binding + '==="function"?' + policy.binding + '(' + JSON.stringify(input) + '):null';
    const response = await stage.exchange(tab, code);
    if (typeof response === 'string' && response.length <= 512 * 1024) return JSON.parse(response);
  }
  async function release(session: Session, failed: boolean, resume: boolean) {
    const { id, player, tab } = session;
    session.player = session.id = session.bounds = session.metricsAt = undefined;
    session.failed = false;
    document.documentElement.removeAttribute('data-mm-site-video');
    if (player) {
      await player.destroy().catch(() => {});
      await stage.request({ operation: 'inlineVideo', tabId: tab, bounds: null }).catch(() => {});
    }
    if (id) await send(tab, { id, release: true, failed, resume }).catch(() => {});
  }
  async function tick(session: Session) {
    const { tab, abort } = session;
    const signal = abort.signal;
    if (session.failed) throw Error('Decoder stopped');
    let reply: Reply | undefined;
    const initial = !session.player;
    if (!session.player) {
      const offer = await send<Offer>(tab, null);
      if (!offer || typeof offer.id !== 'string' || !/^\d{1,10}(-\d{1,10}){3}$/.test(offer.id)) return;
      signal.throwIfAborted();
      session.id = offer.id;
      const movie = siteMovie(offer, policy);
      // Start on the page manifest. Only the final placement needs its DOM.
      const timeout = window.setTimeout(() => { session.failed = true; abort.abort(); }, 8500);
      try {
        session.player = await openNative(movie, signal, () => { session.failed = true; }, undefined,
          { tabId: tab, url: offer.page, stage: stage.inlineMovie });
      } finally { clearTimeout(timeout); }
      signal.throwIfAborted();
      if (Math.abs(session.player.state().duration - offer.duration) > 2) throw Error('Page changed');
      const until = performance.now() + 2200;
      do {
        signal.throwIfAborted();
        reply = await send<Reply>(tab, { id: offer.id, take: true });
        if (!reply?.waiting) break;
        await new Promise(resolve => setTimeout(resolve, 65));
      } while (performance.now() < until);
      if (reply?.waiting) throw Error('Missing video surface');
    } else {
      const player = session.player;
      const { time, duration, paused, ended, seekable } = player.state();
      let statistics;
      if (session.metricsAt !== undefined && performance.now() >= session.metricsAt) {
        // Never expose URLs, track names, device identifiers or the native bridge.
        const stats = await Promise.resolve(player.statistics()).catch(() => undefined);
        if (stats) {
          const { pipeline, width, height, videoCodec, audioCodec, hardwareDecoder, dropped } = stats;
          statistics = { pipeline, width, height, videoCodec, audioCodec, hardwareDecoder, dropped };
        }
        session.metricsAt = performance.now() + 500;
      }
      reply = await send<Reply>(tab, { id: session.id, state: {
        time, duration, paused, ended, seekable, statistics, ...player.levels?.saved(), quality: Number(player.renditions?.selected() ?? 0),
      } });
    }
    signal.throwIfAborted();
    if (!reply || reply.id !== session.id) { await release(session, false, false); return; }
    session.metricsAt = reply.statistics === true ? session.metricsAt ?? 0 : undefined;
    const bounds = rectangle(reply.bounds), key = JSON.stringify(bounds);
    if (session.bounds !== key) {
      await stage.request({ operation: 'inlineVideo', tabId: tab, bounds });
      signal.throwIfAborted();
      session.bounds = key;
      document.documentElement.setAttribute('data-mm-site-video', '');
    }
    await apply(session.player, reply.changes, initial);
  }
  function poll(session: Session) {
    if (current !== session) return;
    session.pending = tick(session).catch(async () => {
      if (current !== session) return;
      await release(session, true, true);
      if (session.abort.signal.aborted) session.abort = new AbortController();
    }).then(() => {
      if (current === session) timer = window.setTimeout(() => poll(session), session.player ? 90 : 1100);
    });
  }
  return async (tab?: string, resume = false) => {
    if (current && tab === current.tab) {
      // The WebView can move (e.g. a find bar opens) while its video stays
      // at exactly the same document-relative coordinates.
      current.bounds = undefined;
      return;
    }
    const old = current;
    current = undefined;
    clearTimeout(timer);
    if (old) {
      old.abort.abort();
      await old.pending;
      await release(old, false, resume);
    }
    if (tab) {
      current = { tab, abort: new AbortController() };
      poll(current);
    }
  };
}
