import { useLayoutEffect, useState } from 'react';
import { useDevicePreferences } from './device-preferences';

// Only observe the title under the pointer, even on a large library shelf.
export function HoverTitle({ as: Tag = 'bdi', className, lang, children }: { as?: 'h1' | 'bdi' | 'small' | 'span'; className?: string; lang?: string; children: string }) {
  const [viewport, setViewport] = useState<HTMLElement>();
  const { reduced } = useDevicePreferences();
  useLayoutEffect(() => {
    if (!viewport) return;
    const track = viewport.firstElementChild as HTMLElement;
    const measure = () => {
      // The scrolling transform can change a bounding rectangle by a fraction
      // of a pixel. Compare layout widths so a title stops as soon as it fits.
      const width = track.offsetWidth;
      const wrapped = getComputedStyle(viewport).whiteSpace !== 'nowrap';
      const clipped = wrapped ? viewport.scrollHeight > viewport.clientHeight : width > viewport.clientWidth;
      if (clipped && !wrapped && !reduced) {
        track.dataset.repeat = children;
        track.style.animationDuration = (width / 36 + 1) + 's';
      } else {
        delete track.dataset.repeat;
        track.style.removeProperty('animation-duration');
      }
      if (clipped && (wrapped || reduced)) viewport.title = children;
      else viewport.removeAttribute('title');
    };
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    measure();
    return () => {
      observer.disconnect();
      delete track.dataset.repeat;
      track.style.removeProperty('animation-duration');
      viewport.removeAttribute('title');
    };
  }, [viewport, children, reduced]);
  return <Tag className={className ? 'hover-title ' + className : 'hover-title'} dir="auto" lang={lang}
    onPointerEnter={event => { if (event.pointerType === 'mouse') setViewport(event.currentTarget); }}
    onPointerLeave={() => setViewport(undefined)} onPointerCancel={() => setViewport(undefined)}>
    <span>{children}</span>
  </Tag>;
}
