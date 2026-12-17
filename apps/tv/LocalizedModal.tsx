import { useInterfaceDirection } from '@mediamanager/i18n/react';
import { useEffect, useRef, type ComponentProps, type RefObject } from 'react';
import { Modal as NativeModal, Platform, View, type PressableInstance } from 'react-native';

export type FocusButton = PressableInstance & { requestTVFocus?(): void };
type Props = ComponentProps<typeof NativeModal> & { returnFocus?: RefObject<FocusButton | null> };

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
