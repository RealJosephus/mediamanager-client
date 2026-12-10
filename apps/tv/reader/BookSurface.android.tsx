import { requireNativeView } from 'expo';
import { useImperativeHandle, useRef, type Ref } from 'react';
import type { NativeSyntheticEvent, ViewProps } from 'react-native';
import type { SurfaceProps } from './BookSurface';
import type { ReaderEvent } from './session';

type Handle = { turn(direction: number): Promise<void>; unlock(password: string): Promise<void> };
const Page = requireNativeView<ViewProps & { ref?: Ref<Handle>; document: string; onReaderEvent(event: NativeSyntheticEvent<{ json: string }>): void }>('TVBook');

export function BookSurface({ ref, book, event }: SurfaceProps) {
  const native = useRef<Handle>(null);
  useImperativeHandle(ref, () => ({
    turn(direction) { void native.current?.turn(direction).catch(() => event({ kind: 'error' })); },
    unlock(password) { void native.current?.unlock(password).catch(() => event({ kind: 'error' })); },
  }));
  return <Page ref={native} style={{ flex: 1 }} document={JSON.stringify({ url: book.url, format: book.format, position: book.position ?? 0 })}
    onReaderEvent={message => {
      try { event(JSON.parse(message.nativeEvent.json) as ReaderEvent); }
      catch { event({ kind: 'error' }); }
    }} />;
}
