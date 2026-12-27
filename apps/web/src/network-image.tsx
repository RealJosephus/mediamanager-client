import { useLayoutEffect, useRef, useState, type ComponentPropsWithRef } from 'react';
import { readLibraryImage, routesLibraryAsset } from './library-asset';

type Image = ComponentPropsWithRef<'img'>;

/** Keep a lazy image dormant until it approaches the viewport. Never put
 * its original URL on a native WebView, even while the request is pending. */
function RoutedImage({ src, ref, ...props }: Image & { src: string }) {
  const node = useRef<HTMLImageElement | null>(null);
  const [blob, setBlob] = useState<string>();
  useLayoutEffect(() => {
    const element = node.current;
    if (!element) return;
    const controller = new AbortController();
    const { signal } = controller;
    let observer: IntersectionObserver | undefined;
    let url: string | undefined;
    let started = false;
    function load() {
      if (started || signal.aborted) return;
      started = true;
      observer?.disconnect();
      void readLibraryImage(src, signal).then(file => {
        if (!signal.aborted) setBlob(url = URL.createObjectURL(file));
      }).catch(() => {
        if (!signal.aborted) element?.dispatchEvent(new Event('error'));
      });
    }
    if (props.loading === 'lazy' && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(records => {
        if (records.some(record => record.isIntersecting)) load();
      }, { rootMargin: '320px' });
      observer.observe(element);
    } else load();
    return () => {
      controller.abort();
      observer?.disconnect();
      if (url) URL.revokeObjectURL(url);
    };
  }, [src, props.loading]);
  return <img {...props} src={blob} ref={element => {
    node.current = element;
    if (typeof ref === 'function') return ref(element);
    if (ref) ref.current = element;
  }} />;
}

export function NetworkImage(props: Image) {
  return props.src && routesLibraryAsset(props.src)
    ? <RoutedImage {...props} src={props.src} key={props.src} />
    : <img {...props} />;
}
