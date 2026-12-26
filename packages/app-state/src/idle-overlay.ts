import { motion } from '@mediamanager/design-tokens';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export const overlayIdleMs = motion.osdIdleHideMs;
export const overlayFadeMs = motion.crossfade.durationMs;

/** The countdown belongs to the active media, never to its own visibility or playback clock. */
export function useIdleOverlay(owner?: string | null) {
  const [inactive, setInactive] = useState(false);
  const reset = useRef<((mayWake: boolean) => void) | undefined>(undefined);
  const wake = useCallback(() => reset.current?.(true), []);
  const keepVisible = useCallback(() => reset.current?.(false), []);
  useLayoutEffect(() => {
    if (!owner) { setInactive(false); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    reset.current = mayWake => {
      // A native focus transfer can arrive between timer expiry and React
      // committing the hidden controls. Only actual input may wake them.
      if (!mayWake && timer === undefined) return;
      clearTimeout(timer);
      setInactive(false);
      timer = setTimeout(() => { timer = undefined; setInactive(true); }, overlayIdleMs);
    };
    reset.current(true);
    return () => { clearTimeout(timer); reset.current = undefined; };
  }, [owner]);
  return { inactive: !!owner && inactive, wake, keepVisible };
}
