import { useInterfaceDirection } from '@mediamanager/i18n/react';
import { useEffect, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { Modal as NativeModal, Platform, View, type PressableInstance } from 'react-native';

export type FocusButton = PressableInstance & { requestTVFocus?(): void };
type Props = ComponentProps<typeof NativeModal> & { returnFocus?: RefObject<FocusButton | null> };

// tvOS Fabric dismisses the native controller before delivering Menu. When
// Back pops only one layer or is blocked by a write, present the surviving
// screen again. Callers keep the draft and navigation state above this host.
export function LayeredModal({ onRequestClose, ...props }: Props) {
  const [presentation, setPresentation] = useState(0);
  const previous = useRef(presentation);
  useEffect(() => {
    const dismissed = previous.current !== presentation;
    previous.current = presentation;
    // On Menu the old controller has already dismissed with visible=true.
    // Its replacement never opens if the caller just closed the final layer.
    if (!dismissed || props.visible !== false || !props.returnFocus) return;
    const frame = requestAnimationFrame(() => props.returnFocus?.current?.requestTVFocus?.());
    return () => cancelAnimationFrame(frame);
  }, [presentation, props.visible, props.returnFocus]);
  return <Modal key={presentation} {...props} onRequestClose={event => {
    onRequestClose?.(event);
    if (Platform.OS === 'ios') setPresentation(value => value + 1);
  }} />;
}

// Native modals mount outside the application root and do not inherit its layout direction.
export function Modal({ children, returnFocus, onDismiss, ...props }: Props) {
  const direction = useInterfaceDirection();
  const visible = props.visible !== false;
  const wasOpen = useRef(visible);
  // Android has no onDismiss. Wait for the close commit before focusing the
  // underlying screen, and cancel a pending return if the user reopens a panel.
  useEffect(() => {
    const closed = wasOpen.current && !visible;
    wasOpen.current = visible;
    if (!closed || !returnFocus || Platform.OS !== 'android') return;
    const frame = requestAnimationFrame(() => returnFocus.current?.requestTVFocus?.());
    return () => cancelAnimationFrame(frame);
  }, [visible, returnFocus]);
  return <NativeModal {...props} onDismiss={() => {
    onDismiss?.();
    if (!visible && Platform.OS === 'ios') returnFocus?.current?.requestTVFocus?.();
  }}><View style={{ flex: 1, direction }}>{children}</View></NativeModal>;
}
