import { File } from 'expo-file-system';
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import type { SurfaceProps } from './BookSurface';
import { appleBook, type VisiblePage } from './apple-book';

type PageRequest = { page: VisiblePage; retry: boolean };

export function BookSurface({ ref, book, initialDisplay, event }: SurfaceProps) {
  const reader = useRef<ReturnType<typeof appleBook> | undefined>(undefined);
  const listener = useRef(event); listener.current = event;
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [request, setRequest] = useState<PageRequest>();
  const shown = useRef<string[]>([]), pending = useRef<PageRequest | undefined>(undefined);
  const loadedFrames = useRef(new Set<string>());
  const display = useCallback((page: VisiblePage, retry = false) => {
    loadedFrames.current.clear();
    pending.current = { page, retry };
    setRequest(pending.current);
  }, []);
  const failed = useCallback((current: PageRequest) => {
    if (pending.current !== current) return;
    if (!current.retry) { display(current.page, true); return; }
    pending.current = undefined;
    listener.current({ kind: 'error' });
  }, [display]);
  useEffect(() => {
    if (!request || pending.current !== request) return;
    // Local PNGs are already rendered. Remount once if the native image
    // view never reports a result, then let the reader offer a real retry.
    const timer = setTimeout(() => failed(request), 4000);
    return () => clearTimeout(timer);
  }, [request, failed]);
  function loaded(current: PageRequest, uri: string) {
    if (pending.current !== current) return;
    const { page } = current;
    loadedFrames.current.add(uri);
    if (loadedFrames.current.size !== page.frames.length) return;
    pending.current = undefined;
    const previous = shown.current;
    shown.current = page.frames.map(item => item.uri);
    listener.current({ kind: 'page', location: page.location,
      excerpt: page.frames.map(item => item.text).join(' ').trim().replace(/\s+/gu, ' ').slice(0, 160) });
    for (const old of previous) {
      try { const file = new File(old); if (file.exists) file.delete(); }
      catch { /* The document releases its cache directory on close. */ }
    }
  }
  useImperativeHandle(ref, () => ({
    configure(display) { reader.current?.configure(display); },
    go(target) { reader.current?.go(target); },
    turn(direction) { reader.current?.turn(direction); },
    unlock(password) { reader.current?.unlock(password); },
  }), []);
  useEffect(() => {
    if (!size) return;
    let active = true;
    try {
      const session = appleBook(book, size.width, size.height, initialDisplay, next => {
        if (active) display(next);
      }, value => { if (active) listener.current(value); });
      reader.current = session;
      session.open();
      return () => {
        active = false; reader.current = undefined; pending.current = undefined; shown.current = [];
        void session.close().catch(() => undefined);
      };
    } catch { listener.current({ kind: 'error' }); }
  }, [book, size, initialDisplay, display]);
  const page = request?.page;
  return <View style={{ flex: 1 }} onLayout={({ nativeEvent: { layout } }) => {
    const width = Math.floor(layout.width), height = Math.floor(layout.height);
    // Password and status controls can resize the surface. Keep the document
    // and its pagination alive; the image view fits the page to the new bounds.
    if (width > 0 && height > 0) setSize(old => old ?? { width, height });
  }}>
    {request && page && <View style={[StyleSheet.absoluteFill, { direction: page.direction, flexDirection: 'row', justifyContent: 'center' }]}>
      {page.frames.map(frame => <Image key={frame.uri + (request.retry ? '/retry' : '')} source={{ uri: frame.uri }} accessibilityLabel={frame.text || undefined}
        resizeMode="contain" style={{ width: page.paired ? '50%' : '100%', height: '100%' }}
        onLoad={() => loaded(request, frame.uri)} onError={() => failed(request)} />)}
    </View>}
  </View>;
}
