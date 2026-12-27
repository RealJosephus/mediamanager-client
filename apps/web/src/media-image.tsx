import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type SyntheticEvent,
} from 'react';
import { embedderPolicy } from '../isolation-headers.mjs';
import { routesLibraryAsset } from './library-asset';
import { NetworkImage } from './network-image';

// Under require-corp, an opaque first request can leave WebKit with a cached
// response lacking CORS headers even when the server accepts anonymous CORS.
const preferCors = globalThis.crossOriginIsolated && embedderPolicy(navigator.userAgent) === 'require-corp';

// A cached image response may vary by Accept but not Origin. A regular CORS
// read can still recover the original artwork without changing signed URLs.
async function recoverArtwork(src: string, signal: AbortSignal) {
  const response = await fetch(src, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!response.ok || !/^image\/(?:avif|gif|jpe?g|png|webp|bmp)(?:;|$)/i.test(response.headers.get('Content-Type') ?? '')) return;
  return response.blob();
}

export type MediaImageVariant = 'card' | 'backdrop' | 'avatar' | 'micro' | 'lightbox' | 'logo';
type ImagePhase = 'loading' | 'cached' | 'loaded' | 'error';
export function ImagePending({ label }: { label: string }) {
  return <span className="catalog-pending" data-card="" role="status" aria-label={label} />;
}

type LogoShape = 'tall' | 'square' | 'wide';

function classifyLogo(width: number, height: number): LogoShape | undefined {
  if (!width || !height) return undefined;
  const ratio = width / height;
  return ratio < 0.9 ? 'tall' : ratio <= 1.55 ? 'square' : 'wide';
}

export interface MediaImageProps {
  readonly src?: string;
  readonly alt?: string;
  readonly variant?: MediaImageVariant;
  readonly className?: string;
  readonly frameClassName?: string;
  readonly lazy?: boolean;
  readonly decoding?: 'sync' | 'async' | 'auto';
  readonly draggable?: boolean;
  readonly style?: CSSProperties;
  readonly fallback?: ReactNode;
  readonly imgRef?: Ref<HTMLImageElement>;
  onLoad?(event: SyntheticEvent<HTMLImageElement>): void;
  onError?(): void;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === 'function') ref(value);
  else (ref as { current: T | null }).current = value;
}

export function MediaImage({
  src,
  alt = '',
  variant = 'card',
  className,
  frameClassName,
  lazy = false,
  decoding = 'async',
  draggable = false,
  style,
  fallback = null,
  imgRef,
  onLoad,
  onError,
}: MediaImageProps) {
  const localRef = useRef<HTMLImageElement | null>(null);
  const [retry, setRetry] = useState<{ src: string; url?: string }>();
  const recovery = useRef<AbortController | null>(null);
  const remote = !!src && globalThis.crossOriginIsolated && /^https?:\/\//i.test(src) && !src.startsWith(location.origin + '/');
  const alternative = retry?.src === src ? retry : undefined;
  const cors = remote && (alternative ? !preferCors : preferCors);
  const [record, setRecord] = useState<{ src?: string; phase: ImagePhase; logoShape?: LogoShape }>(() => ({ src, phase: 'loading' }));
  const phase: ImagePhase = record.src === src ? record.phase : 'loading';
  const logoShape = variant === 'logo' && record.src === src ? record.logoShape : undefined;

  function failed(node: HTMLImageElement) {
    if (node !== localRef.current) return;
    if (src && remote && !alternative && !routesLibraryAsset(src)) {
      if (!preferCors) setRetry({ src });
      else if (!recovery.current) {
        recovery.current = new AbortController();
        const { signal } = recovery.current;
        void recoverArtwork(src, signal).catch(() => undefined).then(blob => {
          if (signal.aborted) return;
          // A server without CORS may still explicitly allow opaque images via CORP.
          const url = blob && URL.createObjectURL(blob);
          if (url) signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
          setRetry({ src, url });
        });
      }
      return;
    }
    setRecord(prev => prev.src === src && prev.phase === 'error' ? prev : { src, phase: 'error' });
    onError?.();
  }

  useLayoutEffect(() => {
    if (retry && retry.src !== src) setRetry(undefined);
    return () => {
      recovery.current?.abort();
      recovery.current = null;
    };
  }, [src]);

  useLayoutEffect(() => {
    if (!src) return;
    const node = localRef.current;
    if (node && node.hasAttribute('src') && node.complete) {
      if (node.naturalWidth > 0) {
        const nextShape = variant === 'logo' ? classifyLogo(node.naturalWidth, node.naturalHeight) : undefined;
        setRecord(prev => (
          prev.src === src && (prev.phase === 'cached' || prev.phase === 'loaded') && prev.logoShape === nextShape
            ? prev
            : { src, phase: 'cached', logoShape: nextShape }
        ));
      } else failed(node);
    }
  }, [src, variant, cors]);

  if (!src || phase === 'error') {
    return <>{fallback}</>;
  }

  const image = (
    <NetworkImage
      key={cors ? 'cors' : 'default'}
      crossOrigin={cors ? 'anonymous' : undefined}
      ref={node => {
        localRef.current = node;
        assignRef(imgRef, node);
      }}
      src={alternative?.url ?? src}
      alt={alt}
      loading={lazy ? 'lazy' : undefined}
      decoding={decoding}
      draggable={draggable}
      referrerPolicy="no-referrer"
      style={style}
      className={'mm-img' + (className ? ' ' + className : '')}
      data-img-variant={variant}
      data-img-state={phase}
      data-logo-shape={logoShape}
      onLoad={event => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        const nextShape = variant === 'logo' ? classifyLogo(naturalWidth, naturalHeight) : undefined;
        setRecord(prev => (
          prev.src === src && prev.phase === 'cached' && prev.logoShape === nextShape
            ? prev
            : { src, phase: prev.src === src && prev.phase === 'cached' ? 'cached' : 'loaded', logoShape: nextShape }
        ));
        onLoad?.(event);
      }}
      onError={event => failed(event.currentTarget)}
    />
  );

  if (frameClassName) {
    return <span className={frameClassName} data-frame-state={phase}>{image}</span>;
  }
  return image;
}
