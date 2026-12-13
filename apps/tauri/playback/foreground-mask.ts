import type { VideoMaskDescriptor } from '../../../packages/plugin-sdk/src/index.ts';

export type NativeMaskPlan = VideoMaskDescriptor & { pluginId: string };

export interface NativeCommentScene {
  type: 'scene';
  width: number;
  height: number;
  font: number;
  opacity: number;
  cues: {
    start: number;
    end: number;
    fromX: number;
    toX: number;
    y: number;
    text: string;
    color: number;
  }[];
}

export function nativeMaskConfiguration(plan: NativeMaskPlan) {
  const { pluginId, modelAsset, modelMetadataAsset, inputWidth, inputHeight, foregroundChannel = 0,
    desktopHz, mobileHz, confidenceThreshold, featherRadiusPx, temporalAlpha } = plan;
  return { type: 'configure' as const, pluginId, modelAsset, modelMetadataAsset, inputWidth, inputHeight,
    foregroundChannel, desktopHz, mobileHz, confidenceThreshold, featherRadiusPx, temporalAlpha };
}

export type NativeMaskUpdate = ReturnType<typeof nativeMaskConfiguration> | NativeCommentScene | { type: 'clear' };
