import { motion } from '@mediamanager/design-tokens';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export const overlayIdleMs = motion.osdIdleHideMs;
export const overlayFadeMs = motion.crossfade.durationMs;

/** The countdown belongs to the active media, never to its own visibility or playback clock. */
export function useIdleOverlay(owner?: string | null) {
  const [inactive, setInactive] = useState(false);
  const reset = useRef<(() => void) | undefined>(undefined);
  const wake = useCallback(() => reset.current?.(), []);
  useLayoutEffect(() => {
    if (!owner) { setInactive(false); return; }
    let timer: ReturnType<typeof setTimeout>;
    reset.current = () => {
      clearTimeout(timer);
      setInactive(false);
      timer = setTimeout(() => setInactive(true), overlayIdleMs);
    };
    reset.current();
    return () => { clearTimeout(timer); reset.current = undefined; };
  }, [owner]);
  return { inactive: !!owner && inactive, wake };
}
