import { message as localText } from '@mediamanager/i18n';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { bookFormat, bookFormats, type bookPreferences } from '@mediamanager/app-state/reading';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceBookManifest } from '@mediamanager/plugin-sdk';
import { lazy, Suspense, useEffect, useRef, useState, type ComponentProps } from 'react';
import { Icon } from './icon';
import { EmptyState } from './empty-state';
import { openPluginWorker } from './library-source';
import type { LibraryHost } from './library-host-port';
import type { BookBytes } from './book-reader-io';
import { workerDigest } from './worker-digest';

const BookReader = lazy(() => import('./book-reader'));

export interface DownloadBook {
  id: string;
  name: string;
  bytes: BookBytes;
  format: SourceBookManifest['format'];
  state: ReturnType<typeof bookPreferences>;
  resume(): Promise<void>;
}
export const readerExtensions = bookFormats.map(type => '.' + type).join(',');

export function BookPicker({ select, disabled }: { select(file: File): void; disabled?: boolean }) {
  const t = useMessages(), input = useRef<HTMLInputElement>(null);
  return <>
    <input ref={input} type="file" className="hidden" accept={readerExtensions} aria-label={t('reader:file')}
      onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) select(file);
      }} />
    <button className="secondary" data-reader-entry="picker" disabled={disabled} onClick={() => input.current?.click()} aria-label={t('reader:open')}>
      <Icon name="book-open" /><span>{t('reader:open')}</span></button>
  </>;
}

async function fingerprint(file: File) {
  // Avoid copying a large archive to obtain a stable, opaque local progress key.
  const length = 65536;
  const sample = new Blob([JSON.stringify([file.name, file.size]), file.slice(0, length),
    file.slice(Math.max(length, file.size / 2 - length / 2), Math.min(file.size - length, file.size / 2 + length / 2)),
    file.slice(Math.max(length, file.size - length))]);
  return Array.from(await workerDigest(new Uint8Array(await sample.arrayBuffer())),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

type Session = Pick<ComponentProps<typeof BookReader>, 'book' | 'source'>;
async function prepare(file: File | DownloadBook, host: LibraryHost | undefined,
  worker: ReturnType<typeof openPluginWorker> | undefined): Promise<Session> {
  const title = file.name, slotId = 'files';
  if (!(file instanceof File)) {
    if (!host) throw Error('Missing host');
    const { state, format, bytes, id } = file;
    const saved = await state.read(format).catch(() => ({}));
    return {
      book: { title, id, bytes, slotId, format, ...saved },
      source: {
        readPreference: name => host.storage({ operation: 'readPreference', name }) as Promise<string | null>,
        async writePreference(name, value) { await host.storage({ operation: 'writePreference', name, value }); },
        reportBookProgress: (_, position) => state.write(position),
        setReadingDirection: (_, value) => state.direction(value),
      },
    };
  }
  const format = bookFormat(title);
  if (!format || !file.size || !worker) throw Error(localText('player:unsupportedFile'));
  const id = await fingerprint(file);
  const saved = await worker.call('localBookState', id, format).catch(() => ({}));
  return {
    book: { title, id, bytes: file, slotId, format, ...saved },
    source: {
      readPreference: name => worker.call('readPreference', name),
      writePreference: (name, value) => worker.call('writePreference', name, value),
      reportBookProgress: (_, position) => worker.call('saveLocalBook', id, position),
      setReadingDirection: (_, value) => worker.call('setReadingDirection', id, value),
    },
  };
}

export function LocalReader({ file, host, back }: { file: File | DownloadBook; host?: LibraryHost; back(): void }) {
  const t = useMessages(), release = useRef<(() => Promise<boolean>) | null>(null);
  // Some entry points (including the local stage) remount after reading.
  const [entry] = useState(() => document.activeElement?.getAttribute('data-reader-entry'));
  const [session, setSession] = useState<Session>(), [error, setError] = useState(false);
  const [returning, setReturning] = useState(false);
  useEffect(() => {
    let active = true;
    const worker = file instanceof File ? openPluginWorker(host) : undefined;
    void prepare(file, host, worker).then(value => {
      if (active) setSession(value);
    }, () => { if (active) setError(true); });
    return () => {
      active = false;
      if (worker) void worker.call('release').catch(() => {}).finally(worker.close);
    };
  }, [file, host]);
  async function leave() {
    if (returning) return;
    if (file instanceof File) {
      back();
      if (entry) requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return;
        const trigger = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-reader-entry]:enabled'))
          .find(button => button.dataset.readerEntry === entry && button.getClientRects().length && !button.closest('[inert]'));
        trigger?.focus();
      });
      return;
    }
    setSession(undefined); setReturning(true);
    try { await file.resume(); back(); }
    catch { setReturning(false); setError(true); }
  }
  useBackAction('stage', !session ? leave : undefined);
  const loading = <p role="status">{t('reader:loading')}</p>;
  return <section className="local-reader">
    {session ? <Suspense fallback={loading}><BookReader {...session} release={release} back={() => void leave()} /></Suspense> :
      error ? <EmptyState role="alert" icon="book-open" title={t('library:readerError')} hint={file.name}>
        <button className="secondary" autoFocus disabled={returning} onClick={() => void leave()}>
          {t(file instanceof File ? 'common:close' : 'library:backToDownloads')}</button>
      </EmptyState> : loading}
  </section>;
}
