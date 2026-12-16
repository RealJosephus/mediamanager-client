import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type SyntheticEvent,
} from 'react';

export type MediaImageVariant = 'card' | 'backdrop' | 'avatar' | 'micro' | 'lightbox' | 'logo';
type ImagePhase = 'loading' | 'cached' | 'loaded' | 'error';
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
  const [corsRetry, retryWithCors] = useState<string>();
  const [record, setRecord] = useState<{ src?: string; phase: ImagePhase; logoShape?: LogoShape }>(() => ({ src, phase: 'loading' }));
  const phase: ImagePhase = record.src === src ? record.phase : 'loading';
  const logoShape = variant === 'logo' && record.src === src ? record.logoShape : undefined;

  function failed(node: HTMLImageElement) {
    // Isolated pages can reject an opaque image even when its host allows anonymous CORS.
    if (src && !node.crossOrigin && window.crossOriginIsolated && /^https?:\/\//i.test(src)
      && !node.src.startsWith(location.origin + '/')) {
      retryWithCors(src);
      return;
    }
    setRecord(prev => prev.src === src && prev.phase === 'error' ? prev : { src, phase: 'error' });
    onError?.();
  }

  useLayoutEffect(() => {
    if (!src) return;
    const node = localRef.current;
    if (node && node.complete) {
      if (node.naturalWidth > 0) {
        const nextShape = variant === 'logo' ? classifyLogo(node.naturalWidth, node.naturalHeight) : undefined;
        setRecord(prev => (
          prev.src === src && (prev.phase === 'cached' || prev.phase === 'loaded') && prev.logoShape === nextShape
            ? prev
            : { src, phase: 'cached', logoShape: nextShape }
        ));
      } else failed(node);
    }
  }, [src, variant, corsRetry]);

  if (!src || phase === 'error') {
    return <>{fallback}</>;
  }

  const image = (
    <img
      key={corsRetry === src ? 'cors' : 'default'}
      crossOrigin={corsRetry === src ? 'anonymous' : undefined}
      ref={node => {
        localRef.current = node;
        assignRef(imgRef, node);
      }}
      src={src}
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
