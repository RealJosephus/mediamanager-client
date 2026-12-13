import { File } from 'expo-file-system';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import type { SurfaceProps } from './BookSurface';
import { appleBook, type VisiblePage } from './apple-book';

export function BookSurface({ ref, book, initialDisplay, event }: SurfaceProps) {
  const reader = useRef<ReturnType<typeof appleBook> | undefined>(undefined);
  const listener = useRef(event); listener.current = event;
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [page, setPage] = useState<VisiblePage>();
  const shown = useRef<string[]>([]), requested = useRef<VisiblePage | undefined>(undefined);
  const loaded = useRef(new Set<string>());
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
        if (active) { loaded.current.clear(); requested.current = next; setPage(next); }
      }, value => { if (active) listener.current(value); });
      reader.current = session;
      session.open();
      return () => {
        active = false; reader.current = undefined; requested.current = undefined; shown.current = [];
        void session.close().catch(() => undefined);
      };
    } catch { listener.current({ kind: 'error' }); }
  }, [book, size, initialDisplay]);
  return <View style={{ flex: 1 }} onLayout={({ nativeEvent: { layout } }) => {
    const width = Math.floor(layout.width), height = Math.floor(layout.height);
    // Password and status controls can resize the surface. Keep the document
    // and its pagination alive; the image view fits the page to the new bounds.
    if (width > 0 && height > 0) setSize(old => old ?? { width, height });
  }}>
    {page && <View style={[StyleSheet.absoluteFill, { direction: page.direction, flexDirection: 'row', justifyContent: 'center' }]}>
      {page.frames.map(frame => <Image key={frame.uri} source={{ uri: frame.uri }} accessibilityLabel={frame.text || undefined}
        resizeMode="contain" style={{ width: page.paired ? '50%' : '100%', height: '100%' }} onLoad={() => {
          if (requested.current !== page || loaded.current.has(frame.uri)) return;
          loaded.current.add(frame.uri);
          if (loaded.current.size !== page.frames.length) return;
          for (const old of shown.current) { const file = new File(old); if (file.exists) file.delete(); }
          shown.current = page.frames.map(item => item.uri);
          listener.current({ kind: 'page', location: page.location,
            excerpt: page.frames.map(item => item.text).join(' ').trim().replace(/\s+/gu, ' ').slice(0, 160) });
        }} onError={() => { if (requested.current === page) listener.current({ kind: 'error' }); }} />)}
    </View>}
  </View>;
}
