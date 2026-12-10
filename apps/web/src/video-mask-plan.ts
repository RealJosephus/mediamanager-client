import type { PluginManifest, VideoMaskDescriptor } from '@mediamanager/plugin-sdk';

export interface MaskPlan extends VideoMaskDescriptor {
  pluginId: string;
  modelAsset: string;
  modelMetadataAsset: string;
  foregroundChannel: number;
}

export function maskPlan(manifest: PluginManifest, descriptor: VideoMaskDescriptor): MaskPlan {
  const { modelAsset, modelMetadataAsset, inputWidth, inputHeight, desktopHz, mobileHz,
    confidenceThreshold, featherRadiusPx, temporalAlpha, foregroundChannel = 0 } = descriptor;
  const within = (value: number, min: number, max: number) => Number.isFinite(value) && value >= min && value <= max;
  if (manifest.slot !== 'video-mask' || descriptor.outputFormat !== 'r8-alpha'
    || !modelAsset?.endsWith('.tflite') || !manifest.assets?.includes(modelAsset)
    || !modelMetadataAsset?.endsWith('.json') || !manifest.assets.includes(modelMetadataAsset)
    || !Number.isInteger(inputWidth) || !within(inputWidth, 1, 512)
    || !Number.isInteger(inputHeight) || !within(inputHeight, 1, 512)
    || !Number.isInteger(foregroundChannel) || !within(foregroundChannel, 0, 255)
    || !within(desktopHz, 1, 30) || !within(mobileHz, 1, 30)
    || !within(confidenceThreshold, 0, 1) || !within(featherRadiusPx, 0, 8)
    || !within(temporalAlpha, 0, 1)) throw new Error('Unsupported foreground mask descriptor');
  return { ...descriptor, pluginId: manifest.id, modelAsset, modelMetadataAsset, foregroundChannel };
}

/** Source rectangle in CSS pixels relative to the danmaku canvas, including letterboxing. */
export type MaskRect = [left: number, top: number, width: number, height: number];

export type MaskOverlayUpdate =
  | { type: 'mask'; image: ImageBitmap; pts: number; rect: MaskRect; temporalAlpha: number }
  | { type: 'mask-rect'; rect: MaskRect | null }
  | { type: 'mask-clear' };

export interface MaskFrameSource {
  lifetime?: AbortSignal;
  sample(width: number, height: number): Promise<ImageBitmap | null>;
  rect(overlay: HTMLElement): MaskRect | null;
  onSeek?(reset: () => void, signal: AbortSignal): void;
}
