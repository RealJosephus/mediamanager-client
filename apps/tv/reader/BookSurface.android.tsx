import { requireNativeView } from 'expo';
import { useImperativeHandle, useRef, type Ref } from 'react';
import type { NativeSyntheticEvent, ViewProps } from 'react-native';
import type { SurfaceProps } from './BookSurface';
import type { ReaderEvent } from './session';

type Handle = { configure(display: string): Promise<void>; go(target: string): Promise<void>; turn(direction: number): Promise<void>; unlock(password: string): Promise<void> };
const Page = requireNativeView<ViewProps & { ref?: Ref<Handle>; document: string; onReaderEvent(event: NativeSyntheticEvent<{ json: string }>): void }>('TVBook');

export function BookSurface({ ref, book, initialDisplay, event }: SurfaceProps) {
  const native = useRef<Handle>(null);
  useImperativeHandle(ref, () => ({
    go(target) { void native.current?.go(JSON.stringify(target)).catch(() => event({ kind: 'error' })); },
    configure(display) { void native.current?.configure(JSON.stringify(display)).catch(() => event({ kind: 'error' })); },
    turn(direction) { void native.current?.turn(direction).catch(() => event({ kind: 'error' })); },
    unlock(password) { void native.current?.unlock(password).catch(() => event({ kind: 'error' })); },
  }));
  return <Page ref={native} style={{ flex: 1 }} document={JSON.stringify({ url: book.url, format: book.format, display: initialDisplay, position: book.position ?? 0 })}
    onReaderEvent={message => {
      try {
        const value = JSON.parse(message.nativeEvent.json) as ReaderEvent;
        if (value.kind === 'error' && value.stage && ['transport', 'range', 'version', 'layout', 'limit', 'reader'].includes(value.stage)) {
          console.warn('Book reader failed at stage', value.stage);
        }
        event(value);
      }
      catch { event({ kind: 'error' }); }
    }} />;
}
