import { type ReadingTheme } from '@mediamanager/app-state/reading';
import { File } from 'expo-file-system';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import type { SurfaceProps } from './BookSurface';
import { appleBook, type VisiblePage } from './apple-book';

export function BookSurface({ ref, book, initialPaper, event }: SurfaceProps) {
  const reader = useRef<ReturnType<typeof appleBook> | undefined>(undefined);
  const listener = useRef(event); listener.current = event;
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [page, setPage] = useState<VisiblePage>();
  const shown = useRef(''), requested = useRef('');
  useImperativeHandle(ref, () => ({
    paper(theme: ReadingTheme) { reader.current?.paper(theme); },
    turn(direction) { reader.current?.turn(direction); },
    unlock(password) { reader.current?.unlock(password); },
  }), []);
  useEffect(() => {
    if (!size) return;
    let active = true;
    try {
      const session = appleBook(book, size.width, size.height, initialPaper, next => {
        if (active) { requested.current = next.uri; setPage(next); }
      }, value => { if (active) listener.current(value); });
      reader.current = session;
      session.open();
      return () => {
        active = false; reader.current = undefined; requested.current = ''; shown.current = '';
        void session.close().catch(() => undefined);
      };
    } catch { listener.current({ kind: 'error' }); }
  }, [book, size, initialPaper]);
  return <View style={{ flex: 1 }} onLayout={({ nativeEvent: { layout } }) => {
    const width = Math.floor(layout.width), height = Math.floor(layout.height);
    // Password and status controls can resize the surface. Keep the document
    // and its pagination alive; the image view fits the page to the new bounds.
    if (width > 0 && height > 0) setSize(old => old ?? { width, height });
  }}>
    {page && <Image key={page.uri} source={{ uri: page.uri }} accessibilityLabel={page.text || undefined}
      resizeMode="contain" style={StyleSheet.absoluteFill} onLoad={() => {
        if (page.uri !== requested.current || page.uri === shown.current) return;
        const old = shown.current;
        shown.current = page.uri;
        if (old) { const file = new File(old); if (file.exists) file.delete(); }
        listener.current({ kind: 'page', location: page.location, excerpt: page.text.trim().replace(/\s+/gu, ' ').slice(0, 160) });
      }} onError={() => { if (page.uri === requested.current) listener.current({ kind: 'error' }); }} />}
  </View>;
}
