import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useIdleControls } from './transport';
import { fitViewport } from './window-appearance';

export function useReaderDisplay(owner: string | null, surface: RefObject<HTMLElement | null>) {
  const [expanded, setExpanded] = useState(true);
  const { stage, inactive, wake, hide } = useIdleControls(expanded ? owner : null);
  useLayoutEffect(() => fitViewport(stage.current!), [stage]);
  const requested = useRef(false);
  const toggle = useCallback(() => {
    const node = stage.current;
    if (!node) return;
    if (expanded) {
      requested.current = false;
      if (document.fullscreenElement === node) void document.exitFullscreen().catch(() => {});
      setExpanded(false);
    } else {
      requested.current = true;
      setExpanded(true);
      // Some mobile WebViews only support system fullscreen for native video elements.
      if (document.fullscreenEnabled && node.requestFullscreen) void node.requestFullscreen().then(() => {
        if (!requested.current && document.fullscreenElement === node) return document.exitFullscreen();
      }).catch(() => {});
    }
    surface.current?.focus({ preventScroll: true });
  }, [expanded, stage, surface]);
  useLayoutEffect(() => {
    const node = stage.current;
    if (!expanded || !node) return;
    const root = document.documentElement, overflow = root.style.overflow;
    root.style.overflow = 'hidden';
    const blocked: HTMLElement[] = [];
    for (let child = node; child.parentElement; child = child.parentElement) {
      for (const other of child.parentElement.children) {
        if (other !== child && other instanceof HTMLElement && !other.inert) {
          blocked.push(other);
          other.inert = true;
        }
      }
      if (child.parentElement === document.body) break;
    }
    const change = () => {
      if (document.fullscreenElement !== node) { requested.current = false; setExpanded(false); }
    };
    document.addEventListener('fullscreenchange', change);
    return () => {
      document.removeEventListener('fullscreenchange', change);
      root.style.overflow = overflow;
      for (const other of blocked) other.inert = false;
    };
  }, [expanded, stage]);
  return { stage, expanded, inactive, toggle, wake, hide, explicit: expanded && requested.current };
}
