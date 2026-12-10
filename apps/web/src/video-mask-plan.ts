export { maskPlan, type MaskPlan } from '@mediamanager/host-core/video-mask';

/** Source rectangle in CSS pixels relative to the danmaku canvas, including letterboxing. */
export type MaskRect = [left: number, top: number, width: number, height: number];

export type MaskOverlayUpdate =
  | { type: 'mask'; image: ImageBitmap; pts: number; rect: MaskRect; temporalAlpha: number }
  | { type: 'mask-rect'; rect: MaskRect | null }
  | { type: 'mask-clear' };

export interface NativeMaskTarget {
  kind: 'native';
  providers: readonly string[];
  lifetime?: never;
  update(message: import('../../tauri/playback/foreground-mask.ts').NativeMaskUpdate): Promise<void>;
}

export type MaskFrameSource = BrowserMaskSource | NativeMaskTarget;

export interface BrowserMaskSource {
  kind?: 'browser';
  lifetime?: AbortSignal;
  sample(width: number, height: number): Promise<ImageBitmap | null>;
  rect(overlay: HTMLElement): MaskRect | null;
  onSeek?(reset: () => void, signal: AbortSignal): void;
}
