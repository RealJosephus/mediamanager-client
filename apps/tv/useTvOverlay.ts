import { overlayFadeMs, useIdleOverlay } from '@mediamanager/app-state/idle-overlay';
import { useEffect, useState } from 'react';
import { AccessibilityInfo, Animated, Easing } from 'react-native';

export function useTvOverlay(owner?: string, covered = false) {
  const [reader, setReader] = useState(false), [reduce, setReduce] = useState(false);
  const [opacity] = useState(() => new Animated.Value(1));
  const { inactive, wake } = useIdleOverlay(reader || covered ? undefined : owner);
  useEffect(() => {
    let read = true, motion = true;
    const screen = AccessibilityInfo.addEventListener('screenReaderChanged', value => { read = false; setReader(value); });
    const effects = AccessibilityInfo.addEventListener('reduceMotionChanged', value => { motion = false; setReduce(value); });
    void AccessibilityInfo.isScreenReaderEnabled().then(value => { if (read) setReader(value); }).catch(() => {});
    void AccessibilityInfo.isReduceMotionEnabled().then(value => { if (motion) setReduce(value); }).catch(() => {});
    return () => { read = motion = false; screen.remove(); effects.remove(); };
  }, []);
  useEffect(() => {
    if (covered || !inactive || reduce) { opacity.setValue(covered || inactive ? 0 : 1); return; }
    const fade = Animated.timing(opacity, { toValue: 0, duration: overlayFadeMs,
      easing: Easing.inOut(Easing.ease), useNativeDriver: true });
    fade.start();
    return () => fade.stop();
  }, [covered, inactive, reduce, opacity]);
  return { opacity, wake, inactive };
}
