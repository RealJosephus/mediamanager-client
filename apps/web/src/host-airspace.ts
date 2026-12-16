import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { HostAirspaceCoordinator, webPresentation } from '@mediamanager/host-core/web-engine';
import type { ActiveWorkspace } from './native-workspace';
import { visibleHeight } from './window-appearance';

const overlays = 'dialog[open], [data-occludes-page=true], [role="listbox"]:not([hidden]), [aria-modal="true"]:not(dialog):not([hidden])';

export function useHostAirspace(owner: ActiveWorkspace | undefined, viewport: RefObject<HTMLElement | null>,
  tabId: string | undefined, covered: boolean, suspended: boolean) {
  const [failed, setFailed] = useState(false);
  const retry = useRef<() => void>(undefined);
  const schedule = useRef<() => void>(undefined);
  const current = useRef({ tabId, covered });
  useLayoutEffect(() => {
    current.current = { tabId, covered };
    schedule.current?.();
  }, [tabId, covered]);
  useLayoutEffect(() => {
    if (!owner || suspended) return;
    let active = true;
    const channel = new HostAirspaceCoordinator(async state => {
      await owner.present(state);
      if (active) setFailed(false);
    }, () => { if (active) setFailed(true); });
    const display = window.visualViewport;
    let animation = 0;
    let observed: Element[] = [];
    function request() {
      if (active && !animation) animation = requestAnimationFrame(measure);
    }
    const sizes = new ResizeObserver(request);
    function observe(elements: Element[]) {
      if (observed.length === elements.length && observed.every((node, i) => node === elements[i])) return;
      sizes.disconnect();
      observed = elements;
      for (const node of elements) sizes.observe(node);
    }
    function measure() {
      animation = 0;
      const { tabId, covered } = current.current;
      if (!tabId) {
        observe([]);
        channel.update({ occluded: true, pauseMedia: true });
        return;
      }
      const left = display?.offsetLeft ?? 0, top = display?.offsetTop ?? 0;
      const surface = viewport.current;
      const layer = document.querySelector<HTMLElement>(overlays);
      const menu = layer?.querySelector('.address-suggestions') ?? layer;
      const rect = surface?.getBoundingClientRect();
      const scale = (window.devicePixelRatio || 1) * (display?.scale || 1);
      const box = rect && { left: rect.left - left, top: rect.top - top, right: rect.right - left, bottom: rect.bottom - top };
      const screen = { left: 0, top: 0, right: display?.width ?? window.innerWidth, bottom: visibleHeight(window) };
      const next = webPresentation(tabId, box, screen, scale, covered || !!layer);
      if (owner?.liveMenus && rect && menu && document.querySelectorAll('dialog[open]').length <= 1) {
        const r = menu.getBoundingClientRect();
        const radius = parseFloat(getComputedStyle(menu).borderTopLeftRadius) || 0;
        if (r.width && r.height) {
          next.bounds = webPresentation(tabId, box, screen, scale, false).bounds;
          next.menuClip = [
            Math.floor((r.left - rect.left) * scale), Math.floor((r.top - rect.top) * scale),
            Math.ceil((r.right - rect.left) * scale), Math.ceil((r.bottom - rect.top) * scale),
            Math.round(radius * 2 * scale),
          ];
        }
      }
      channel.update(next);
      observe([surface, surface?.parentElement, layer, menu].filter((n): n is Element => !!n));
      // Layout changes are observed. Only sample frames while a relevant
      // element is moving, never for a spinner or an idle browser window.
      if (observed.some(node => node.getAnimations().some(a => a.playState === 'running' &&
          a.effect?.getComputedTiming().endTime !== Infinity))) request();
    }
    const changes = new MutationObserver(() => { if (current.current.tabId) request(); });
    changes.observe(document.documentElement, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['open', 'hidden', 'class', 'style', 'aria-modal', 'role', 'data-occludes-page', 'data-page-fullscreen'] });
    const events = new AbortController();
    const options = { signal: events.signal, capture: true, passive: true };
    const invalidate = () => { channel.retry(); request(); };
    display?.addEventListener('resize', request, options);
    display?.addEventListener('scroll', request, options);
    window.addEventListener('scroll', request, options);
    window.addEventListener('resize', request, options);
    window.addEventListener('host-insets-changed', invalidate, options);
    for (const type of ['transitionrun', 'animationstart']) {
      document.addEventListener(type, event => {
        if (event.target instanceof Element && observed.includes(event.target)) request();
      }, options);
    }
    schedule.current = request;
    retry.current = invalidate;
    measure();
    return () => {
      active = false;
      events.abort();
      sizes.disconnect();
      changes.disconnect();
      document.documentElement.removeAttribute('data-mm-menu');
      cancelAnimationFrame(animation);
      channel.close();
      schedule.current = retry.current = undefined;
    };
  }, [owner, viewport, suspended]);
  return { failed, retry: () => retry.current?.() };
}
