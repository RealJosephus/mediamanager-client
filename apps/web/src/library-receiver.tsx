import { useLayoutEffect, useRef, useState } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { artwork, cardIcon } from '@mediamanager/app-state/home';
import { receiverPreviewLayout, resolveVideoStep, videoPlan, type VideoStep } from '@mediamanager/app-state/video';
import type { ReceiverPreview } from '@mediamanager/app-state/playback-receiver';
import { MediaImage } from './media-image';
import { Icon } from './icon';
import { newLibraryId } from '@mediamanager/app-state/library';
import { changeReceiverQueue, ReceivedAudio, ReceiverClip, isReceiverQueueCommand, receiverHasNext, receiverVideoQueue, type ReceiverMessage, type ReceiverQueue, type ReceiverState } from '@mediamanager/app-state/playback-receiver';
import { useReceiverListening } from '@mediamanager/app-state/music-playback';
import { LibraryMusicPlayer } from './library-music-player';
import { useWebMusic } from './web-music';
import './library-music.css';
import { preparePlaybackAudio } from './browser-levels';
import { LibraryHeading } from './library-heading';
import { Modal } from './modal';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import type { LibraryMovie, openLibrarySource } from './library-source';

type Source = ReturnType<typeof openLibrarySource>;
type Receiver = ReturnType<Source['openReceiver']>;
export class ReceivedVideo extends ReceiverClip {
  readonly kind = 'video';
  readonly generation = newLibraryId();
  readonly release = { current: null as null | (() => Promise<boolean>) };
  readonly movie: LibraryMovie;
  readonly main: LibraryMovie;
  readonly steps: readonly VideoStep[];
  readonly index: number;
  constructor(movie: LibraryMovie, queue: ReceiverQueue, receiver: Receiver, failed: () => void,
    steps: readonly VideoStep[], index = 0, main = movie) {
    super(queue, receiver, failed);
    this.movie = movie;
    this.steps = steps;
    this.index = index;
    this.main = main;
  }
  get reportQueue() { return receiverVideoQueue(this.queue, this.movie.id); }
  protected async finish() { await this.release.current?.(); }
}

type Clip = ReceivedVideo | ReceivedAudio;

function ReceivedMusic({ clip, source, playback, current, clear }: {
  clip: ReceivedAudio; source: Source; playback?: LibraryPlaybackBackend; current(): boolean; clear(): void;
}) {
  const { api, profiles } = useWebMusic(source, playback);
  const remote = useReceiverListening(api, profiles, clip, current, clear);
  return <LibraryMusicPlayer entry={clip.entry} listening={remote} remote={remote} playback={playback} host={source.host} />;
}

function ServerMessage({ message, server }: { message: ReceiverMessage; server: string }) {
  const t = useMessages();
  const toast = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = toast.current;
    if (!node?.showPopover) return;
    // Keep timed notices above a fullscreen player without taking focus.
    node.popover = 'manual';
    node.showPopover();
    return () => { if (node.matches(':popover-open')) node.hidePopover(); };
  }, [message]);
  const content = <>
    {message.title && <strong dir="auto">{message.title}</strong>}
    <p dir="auto">{message.text}</p>
  </>;
  if (message.timed) return <div ref={toast} role="status" className="receiver-toast">
    <small>{t('library:receiverMessage')} · <bdi>{server}</bdi></small>
    {content}
  </div>;
  return <Modal title={t('library:receiverMessage')} navigation={{ icon: 'close', subtitle: server }}
    alert className="receiver-message" onCancel={message.dismiss}>
    {content}
    <button className="primary" onClick={message.dismiss}>{t('common:close')}</button>
  </Modal>;
}

function Preview({ preview }: { preview: ReceiverPreview }) {
  const t = useMessages();
  const card = preview.state === 'ready' ? preview.card : undefined;
  const layout = card && receiverPreviewLayout(card);
  return <article className="receiver-preview" aria-live="polite" aria-busy={preview.state === 'loading'}>
    {card && layout && <div className="receiver-preview-art" style={{ aspectRatio: layout.ratio }} data-shape={layout.shape}>
      <MediaImage src={artwork(card, layout.shape)} fallback={<Icon name={cardIcon[card.kind]} size={48} />} />
    </div>}
    <div className="receiver-preview-copy">
      {card && layout ? <>
        <h2 dir="auto" lang={card.titleLanguage}>{layout.heading}</h2>
        {layout.subtitle && <p dir="auto" lang={card.titleLanguage}>{layout.subtitle}</p>}
        {layout.facts && <p className="receiver-preview-facts">{layout.facts}</p>}
        {card.overview && <p dir="auto" lang={card.overviewLanguage}>{card.overview}</p>}
      </> : <p>{t(preview.state === 'loading' ? 'library:loading' : 'library:requestError')}</p>}
      <div className="receiver-preview-actions">
        {preview.state === 'failed' && <button className="primary" onClick={preview.retry}>{t('common:retry')}</button>}
        <button className="secondary" onClick={preview.dismiss}>{t('common:close')}</button>
      </div>
    </div>
  </article>;
}

export function LibraryReceiver({ slotId, name, source, playback, close }: {
  slotId: string; name: string; source: Source; playback?: LibraryPlaybackBackend; close(): void;
}) {
  const t = useMessages();
  const [state, setState] = useState<ReceiverState>('connecting');
  const [message, showMessage] = useState<ReceiverMessage>();
  const [preview, showPreview] = useState<ReceiverPreview>();
  const [clip, setClip] = useState<Clip>();
  const [, update] = useState(0);
  const receiver = useRef<Receiver | undefined>(undefined);
  const playing = useRef<Clip | undefined>(undefined);
  useBackAction('administration', preview?.dismiss ?? close);
  useLayoutEffect(() => {
    let active = true;
    function show(value?: Clip) {
      playing.current = value;
      if (active) setClip(value);
    }
    const failed = () => { if (active) setState('command-failed'); };
    const remote = source.openReceiver(slotId, value => { if (active) setState(value); }, async (command, valid) => {
      const previous = playing.current;
      if (command.type !== 'stop' && !isReceiverQueueCommand(command)) {
        await previous?.send(command, valid);
        return;
      }
      const change = command.type === 'stop' ? { action: 'stop' as const } : changeReceiverQueue(command, previous?.queue);
      if (!change) return;
      if (change.action === 'stop') {
        try { await previous?.stop(); }
        finally { if (previous === playing.current) show(); }
        return;
      }
      const { queue } = change;
      if (previous && change.action === 'update') {
        previous.change(queue);
        update(value => value + 1);
        return;
      }
      const entry = queue.entries[queue.index]!;
      const position = command.type === 'play' ? command.position : 0;
      const media = await source.call('receiverMedia', slotId, entry.itemId, entry.versionId);
      if (!valid() || !active || playing.current !== previous) return;
      const duration = media.kind === 'audio' ? media.track.duration : media.movie.duration;
      if (duration > 0 && position > duration || (media.kind === 'audio' ? media.slotId !== slotId :
          media.movie.slotId !== slotId || media.movie.missing || entry.versionId && media.movie.versionId !== entry.versionId)) {
        throw Error('unavailable');
      }
      // Validate the selected edition's complete part list before retiring
      // the active decoder. Each part still needs fresh details at its turn.
      const replacement = media.kind === 'audio' ? new ReceivedAudio(media, position, queue, remote, failed)
        : new ReceivedVideo({ ...media.movie, position }, queue, remote, failed,
          await videoPlan(source.video, media.movie, position, false, false, valid));
      if (!valid() || !active || playing.current !== previous) return;
      if (previous) {
        try { await previous.stop(); }
        finally { if (playing.current === previous) show(); }
      }
      if (valid() && active) show(replacement);
    }, showMessage, { idle: () => active && !playing.current, show: showPreview });
    receiver.current = remote;
    const visibility = () => remote.enable(document.visibilityState === 'visible');
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', visibility);
      receiver.current = undefined;
      void remote.close();
      const previous = playing.current;
      playing.current = undefined;
      if (previous) source.retainPlaybackStop(previous.stop());
    };
  }, [source, slotId]);

  function stopped(video: ReceivedVideo, completed: boolean) {
    const current = () => playing.current === video;
    const clear = () => {
      if (!current()) return;
      playing.current = undefined;
      setClip(undefined);
    };
    const remote = receiver.current;
    if (!completed || !current() || !remote) { clear(); return; }
    const index = video.index + 1, step = video.steps[index];
    if (step) {
      void remote.transition(current, async valid => {
        const target = await resolveVideoStep(source.video, video.main, step);
        if (!valid() || !current()) return;
        await video.stop();
        if (!valid() || !current()) return;
        const next = new ReceivedVideo(target, video.queue, remote, () => {
          if (playing.current === next) setState('command-failed');
        }, video.steps, index, video.main);
        playing.current = next;
        setClip(next);
      }).finally(clear);
    } else if (receiverHasNext(video.queue)) {
      // The end listener can predate an insertion. Re-read the current queue.
      void remote.advance(current).finally(clear);
    } else clear();
  }

  const entry = clip?.queue.entries[clip.queue.index];
  const next = clip && receiverHasNext(clip.queue) ? () =>
    void clip.receiver.advance(() => playing.current === clip) : undefined;
  const waiting = state === 'listening' ? 'library:castInstructions' : state === 'registration-failed'
    ? 'library:receiverUnavailable' : state === 'command-failed' ? 'library:playbackFailed' : 'library:connecting';
  return <section className="server-library receiver-page" aria-label={t('library:receiveHere')}>
    <LibraryHeading title={clip?.kind === 'audio' ? clip.entry.track.title : clip?.movie.title ?? t('library:receiveHere')} subtitle={name}
      action={{ label: t('library:stopReceiver'), run: close }} />
    {!clip && preview && <Preview preview={preview} />}
    {(!clip && !preview || state !== 'listening') && <div className="media-list receiver-status">
      <p role="status">{t(waiting)}</p>
      {state === 'registration-failed' && <button className="secondary" onClick={() => {
        preparePlaybackAudio(); receiver.current?.enable(true);
      }}>{t('common:retry')}</button>}
    </div>}
    {clip?.kind === 'audio' && <ReceivedMusic key={clip.entry.key} clip={clip} source={source} playback={playback}
      current={() => playing.current === clip} clear={() => {
        if (playing.current !== clip) return;
        playing.current = undefined;
        setClip(undefined);
      }} />}
    {clip?.kind === 'video' && entry && <LibraryMoviePlayer key={clip.generation} source={source} movie={clip.movie} receiverVideo={clip}
      playback={playback} disabled={false} release={clip.release} autoplay selection={clip.index === 0 ? entry : undefined}
      onNext={next} nextLabel={t('library:castNextItem')} onStopped={completed => stopped(clip, completed)} />}
    {message && <ServerMessage message={message} server={name} />}
  </section>;
}
