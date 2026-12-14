import { useInterfaceDirection } from '@mediamanager/i18n/react';
import type { ComponentProps } from 'react';
import { Modal as NativeModal, View } from 'react-native';

// Native modals mount outside the application root and do not inherit its layout direction.
export function Modal({ children, ...props }: ComponentProps<typeof NativeModal>) {
  const direction = useInterfaceDirection();
  return <NativeModal {...props}><View style={{ flex: 1, direction }}>{children}</View></NativeModal>;
}
