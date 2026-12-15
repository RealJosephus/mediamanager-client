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
  const [record, setRecord] = useState<{ src?: string; phase: ImagePhase }>(() => ({ src, phase: 'loading' }));
  const phase: ImagePhase = record.src === src ? record.phase : 'loading';

  useLayoutEffect(() => {
    if (!src) return;
    const node = localRef.current;
    if (node && node.complete) {
      if (node.naturalWidth > 0) {
        setRecord(prev => (prev.src === src && (prev.phase === 'cached' || prev.phase === 'loaded') ? prev : { src, phase: 'cached' }));
      }
    }
  }, [src]);

  if (!src || phase === 'error') {
    return <>{fallback}</>;
  }

  const image = (
    <img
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
      onLoad={event => {
        setRecord(prev => (prev.src === src && prev.phase === 'cached' ? prev : { src, phase: 'loaded' }));
        onLoad?.(event);
      }}
      onError={() => {
        setRecord({ src, phase: 'error' });
        onError?.();
      }}
    />
  );

  if (frameClassName) {
    return <span className={frameClassName} data-frame-state={phase}>{image}</span>;
  }
  return image;
}
