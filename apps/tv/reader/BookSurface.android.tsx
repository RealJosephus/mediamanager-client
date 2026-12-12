import { type ReadingTheme } from '@mediamanager/app-state/reading';
import { requireNativeView } from 'expo';
import { useImperativeHandle, useRef, type Ref } from 'react';
import type { NativeSyntheticEvent, ViewProps } from 'react-native';
import type { SurfaceProps } from './BookSurface';
import type { ReaderEvent } from './session';

type Handle = { paper(theme: ReadingTheme): Promise<void>; turn(direction: number): Promise<void>; unlock(password: string): Promise<void> };
const Page = requireNativeView<ViewProps & { ref?: Ref<Handle>; document: string; onReaderEvent(event: NativeSyntheticEvent<{ json: string }>): void }>('TVBook');

export function BookSurface({ ref, book, initialPaper, event }: SurfaceProps) {
  const native = useRef<Handle>(null);
  useImperativeHandle(ref, () => ({
    paper(theme) { void native.current?.paper(theme).catch(() => event({ kind: 'error' })); },
    turn(direction) { void native.current?.turn(direction).catch(() => event({ kind: 'error' })); },
    unlock(password) { void native.current?.unlock(password).catch(() => event({ kind: 'error' })); },
  }));
  return <Page ref={native} style={{ flex: 1 }} document={JSON.stringify({ url: book.url, format: book.format, paper: initialPaper, position: book.position ?? 0 })}
    onReaderEvent={message => {
      try { event(JSON.parse(message.nativeEvent.json) as ReaderEvent); }
      catch { event({ kind: 'error' }); }
    }} />;
}
