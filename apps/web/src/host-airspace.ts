import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { HostAirspaceCoordinator, webPresentation } from '@mediamanager/host-core/web-engine';
import type { ActiveWorkspace } from './native-workspace';
import { visibleHeight } from './window-appearance';

export function useHostAirspace(owner: ActiveWorkspace | undefined, viewport: RefObject<HTMLElement | null>,
  tabId: string | undefined, covered: boolean, suspended: boolean) {
  const [failed, setFailed] = useState(false);
  const coordinator = useRef<HostAirspaceCoordinator>(undefined);
  const current = useRef({ tabId, covered });
  useLayoutEffect(() => { current.current = { tabId, covered }; }, [tabId, covered]);
  useLayoutEffect(() => {
    if (!owner || suspended) return;
    let active = true;
    const channel = new HostAirspaceCoordinator(async state => {
      await owner.present(state);
      if (active) setFailed(false);
    }, () => { if (active) setFailed(true); });
    coordinator.current = channel;
    let animation: number;
    let prevStamp = -1;
    const display = window.visualViewport;
    function frame(stamp: number) {
      // A sibling can translate this rectangle without resizing it. Measure the actual
      // intersection once per frame, even when moving between displays of different densities.
      if (prevStamp !== stamp) {
        prevStamp = stamp;
        const { tabId, covered } = current.current;
        const left = display?.offsetLeft ?? 0, top = display?.offsetTop ?? 0;
        const w = display?.width ?? window.innerWidth;
        const overlay = covered || !!document.querySelector('dialog[open], [data-occludes-page=true], [role="listbox"]:not([hidden]), [aria-modal="true"]:not(dialog):not([hidden])');
        const rect = overlay ? undefined : viewport.current?.getBoundingClientRect();
        const scale = (window.devicePixelRatio || 1) * (display?.scale || 1);
        const box = rect && { left: rect.left - left, top: rect.top - top, right: rect.right - left, bottom: rect.bottom - top };
        channel.update(webPresentation(tabId, box, {
          left: 0, top: 0, right: w, bottom: visibleHeight(window),
        }, scale, overlay));
      }
      animation = requestAnimationFrame(frame);
    }
    const invalidate = () => { prevStamp = -1; channel.retry(); };
    display?.addEventListener('resize', invalidate);
    display?.addEventListener('scroll', invalidate);
    window.addEventListener('host-insets-changed', invalidate);
    frame(performance.now());
    return () => {
      display?.removeEventListener('resize', invalidate);
      display?.removeEventListener('scroll', invalidate);
      window.removeEventListener('host-insets-changed', invalidate);
      active = false;
      cancelAnimationFrame(animation);
      channel.close();
      coordinator.current = undefined;
    };
  }, [owner, viewport, suspended]);
  return { failed, retry: () => coordinator.current?.retry() };
}
