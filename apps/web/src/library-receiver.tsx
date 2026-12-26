import { useLayoutEffect, useRef, useState } from 'react';
import { useMessages } from '@mediamanager/i18n/react';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { newLibraryId } from '@mediamanager/app-state/library';
import { receiverHasNext, updateReceiverQueue, type ReceiverMessage, type ReceiverQueue, type ReceiverState } from '@mediamanager/app-state/playback-receiver';
import type { SourceDeviceCommand } from '@mediamanager/plugin-sdk';
import { preparePlaybackAudio } from './browser-levels';
import { LibraryHeading } from './library-heading';
import { Modal } from './modal';
import { LibraryMoviePlayer, type LibraryPlaybackBackend } from './library-movie-player';
import type { LibraryMovie, openLibrarySource } from './library-source';

type Source = ReturnType<typeof openLibrarySource>;
type Receiver = ReturnType<Source['openReceiver']>;
type Control = Exclude<SourceDeviceCommand, { type: 'play' | 'enqueue' | 'next' | 'previous' | 'stop' | 'repeat' | 'shuffle' }>;
interface Transport {
  apply(command: Control): Promise<void>;
  report(): void;
}

// A clip is one occurrence, not one title. Preserve the queue while the
// playback engine recovers, but drop controls attached to a retired decoder.
export class ReceivedVideo {
  // Replaying the same occurrence needs a fresh decoder and session.
  readonly generation = newLibraryId();
  readonly release = { current: null as null | (() => Promise<boolean>) };
  readonly movie: LibraryMovie;
  readonly receiver: Receiver;
  queue: ReceiverQueue;
  private control?: Transport;
  private commands: { command: Control; valid(): boolean }[] = [];
  private running = Promise.resolve();
  private failed: () => void;
  private retired = false;

  constructor(movie: LibraryMovie, queue: ReceiverQueue, receiver: Receiver, failed: () => void) {
    this.movie = movie;
    this.queue = queue;
    this.receiver = receiver;
    this.failed = failed;
  }
  attach(control: Transport) {
    if (this.retired) return () => {};
    this.control = control;
    for (const { command, valid } of this.commands.splice(0)) {
      void this.send(command, valid).catch(() => { if (!this.retired && valid()) this.failed(); });
    }
    return () => {
      if (this.control !== control) return;
      this.control = undefined;
      this.receiver.output();
    };
  }
  async send(command: Control, valid: () => boolean) {
    if (!valid() || this.retired) return;
    const transport = this.control;
    if (!transport) {
      if (this.commands.length >= 16) throw Error('unavailable');
      this.commands.push({ command, valid });
      return;
    }
    const run = this.running.then(async () => {
      if (valid() && !this.retired && this.control === transport) await transport.apply(command);
    });
    this.running = run.catch(() => {});
    await run;
  }
  change(queue: ReceiverQueue) {
    this.queue = queue;
    this.control?.report();
  }
  async stop() {
    this.retired = true;
    this.control = undefined;
    this.commands.length = 0;
    this.receiver.output();
    await this.release.current?.();
  }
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

export function LibraryReceiver({ slotId, name, source, playback, close }: {
  slotId: string; name: string; source: Source; playback?: LibraryPlaybackBackend; close(): void;
}) {
  const t = useMessages();
  const [state, setState] = useState<ReceiverState>('connecting');
  const [message, showMessage] = useState<ReceiverMessage>();
  const [clip, setClip] = useState<ReceivedVideo>();
  const [, update] = useState(0);
  const receiver = useRef<Receiver | undefined>(undefined);
  const playing = useRef<ReceivedVideo | undefined>(undefined);
  useBackAction('administration', close);
  useLayoutEffect(() => {
    let active = true;
    function show(video?: ReceivedVideo) {
      playing.current = video;
      if (active) setClip(video);
    }
    const failed = () => { if (active) setState('command-failed'); };
    const remote = source.openReceiver(slotId, value => { if (active) setState(value); }, async (command, valid) => {
      const previous = playing.current;
      if (command.type === 'stop') {
        try { await previous?.stop(); }
        finally { if (previous === playing.current) show(); }
        return;
      }
      if (command.type !== 'play' && command.type !== 'next' && command.type !== 'previous' &&
          command.type !== 'enqueue' && command.type !== 'repeat' && command.type !== 'shuffle') {
        await previous?.send(command, valid);
        return;
      }
      const queue = updateReceiverQueue(command, previous?.queue);
      if (!queue) return;
      if (previous && (command.type === 'enqueue' || command.type === 'repeat' || command.type === 'shuffle')) {
        previous.change(queue);
        update(value => value + 1);
        return;
      }
      const entry = queue.entries[queue.index]!;
      const position = command.type === 'play' ? command.position : 0;
      const detail = await source.video.details(entry.itemId, entry.versionId, slotId);
      if (!valid() || !active || playing.current !== previous) return;
      if (detail.slotId !== slotId || detail.missing || (entry.versionId && detail.versionId !== entry.versionId)
          || (detail.duration > 0 && position > detail.duration)) throw Error('unavailable');
      if (previous) {
        try { await previous.stop(); }
        finally { if (playing.current === previous) show(); }
      }
      if (valid() && active) show(new ReceivedVideo({ ...detail, position }, queue, remote, failed));
    }, showMessage);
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

  const entry = clip?.queue.entries[clip.queue.index];
  const next = clip && receiverHasNext(clip.queue) ? () =>
    void clip.receiver.advance(() => playing.current === clip) : undefined;
  const waiting = state === 'listening' ? 'library:castInstructions' : state === 'registration-failed'
    ? 'library:receiverUnavailable' : state === 'command-failed' ? 'library:playbackFailed' : 'library:connecting';
  return <section className="server-library receiver-page" aria-label={t('library:receiveHere')}>
    <LibraryHeading title={clip?.movie.title ?? t('library:receiveHere')} subtitle={name}
      action={{ label: t('library:stopReceiver'), run: close }} />
    {(!clip || state !== 'listening') && <div className="media-list receiver-status">
      <p role="status">{t(waiting)}</p>
      {state === 'registration-failed' && <button className="secondary" onClick={() => {
        preparePlaybackAudio(); receiver.current?.enable(true);
      }}>{t('common:retry')}</button>}
    </div>}
    {clip && entry && <LibraryMoviePlayer key={clip.generation} source={source} movie={clip.movie} receiverVideo={clip}
      playback={playback} disabled={false} release={clip.release} autoplay selection={entry}
      onNext={next} nextLabel={t('library:castNextItem')} onStopped={completed => {
        const clear = () => {
          if (clip !== playing.current) return;
          playing.current = undefined;
          setClip(undefined);
        };
        // The end listener can predate an insertion. Re-read the current
        // queue and close this occurrence if advancing is no longer possible.
        if (completed && receiverHasNext(clip.queue)) {
          void clip.receiver.advance(() => playing.current === clip).finally(clear);
        } else clear();
      }} />}
    {message && <ServerMessage message={message} server={name} />}
  </section>;
}
