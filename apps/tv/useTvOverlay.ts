import { overlayFadeMs, useIdleOverlay } from '@mediamanager/app-state/idle-overlay';
import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { AccessibilityInfo, Animated, Easing } from 'react-native';

export function useTvOverlay(owner?: string, manualRevision?: number) {
  const [reader, setReader] = useState(false), [reduce, setReduce] = useState(false);
  const [opacity] = useState(() => new Animated.Value(1));
  const { inactive: idle, wake: reset, keepVisible } = useIdleOverlay(reader ? undefined : owner);
  // A paused receiver has no idle deadline, but can still hide its controls.
  // A real key wakes the overlay. A late focus event alone must not wake it.
  const [hiddenFor, hideFor] = useState<number>();
  const manual = reader ? undefined : manualRevision;
  const hidden = !!manual && hiddenFor === manual;
  const inactive = hidden || idle;
  useLayoutEffect(() => { hideFor(undefined); }, [manual]);
  const wake = useCallback(() => { hideFor(undefined); reset(); }, [reset]);
  const hide = useCallback(() => { if (manual) hideFor(manual); }, [manual]);
  useEffect(() => {
    let read = true, motion = true;
    const screen = AccessibilityInfo.addEventListener('screenReaderChanged', value => { read = false; setReader(value); });
    const effects = AccessibilityInfo.addEventListener('reduceMotionChanged', value => { motion = false; setReduce(value); });
    void AccessibilityInfo.isScreenReaderEnabled().then(value => { if (read) setReader(value); }).catch(() => {});
    void AccessibilityInfo.isReduceMotionEnabled().then(value => { if (motion) setReduce(value); }).catch(() => {});
    return () => { read = motion = false; screen.remove(); effects.remove(); };
  }, []);
  // Keep the native node attached. Replacing it with a number on wake can
  // leave the view at the last native frame (fully transparent) on Android.
  useLayoutEffect(() => {
    if (!inactive || reduce) { opacity.setValue(inactive ? 0 : 1); return; }
    const fade = Animated.timing(opacity, { toValue: 0, duration: overlayFadeMs,
      easing: Easing.inOut(Easing.ease), useNativeDriver: true });
    fade.start();
    return () => fade.stop();
  }, [inactive, reduce, opacity]);
  return { opacity, wake, keepVisible, inactive, hidden, hide: manual ? hide : undefined };
}
