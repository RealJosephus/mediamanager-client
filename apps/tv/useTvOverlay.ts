import { overlayFadeMs, useIdleOverlay } from '@mediamanager/app-state/idle-overlay';
import { useEffect, useMemo, useState } from 'react';
import { AccessibilityInfo, Animated, Easing } from 'react-native';

export function useTvOverlay(owner?: string, covered = false) {
  const [reader, setReader] = useState(false), [reduce, setReduce] = useState(false);
  const { inactive, wake } = useIdleOverlay(reader || covered ? undefined : owner);
  useEffect(() => {
    let read = true, motion = true;
    const screen = AccessibilityInfo.addEventListener('screenReaderChanged', value => { read = false; setReader(value); });
    const effects = AccessibilityInfo.addEventListener('reduceMotionChanged', value => { motion = false; setReduce(value); });
    void AccessibilityInfo.isScreenReaderEnabled().then(value => { if (read) setReader(value); }).catch(() => {});
    void AccessibilityInfo.isReduceMotionEnabled().then(value => { if (motion) setReduce(value); }).catch(() => {});
    return () => { read = motion = false; screen.remove(); effects.remove(); };
  }, []);
  // Restore both layers in the same commit as the modal and its focus target.
  // A native value left attached after idle can leave only the scrims visible on tvOS.
  const fading = useMemo(() => inactive && !reduce ? new Animated.Value(1) : undefined, [inactive, reduce]);
  useEffect(() => {
    if (!fading) return;
    const fade = Animated.timing(fading, { toValue: 0, duration: overlayFadeMs,
      easing: Easing.inOut(Easing.ease), useNativeDriver: true });
    fade.start();
    return () => fade.stop();
  }, [fading]);
  const opacity = fading ?? (covered || inactive ? 0 : 1);
  return { opacity, wake, inactive };
}
