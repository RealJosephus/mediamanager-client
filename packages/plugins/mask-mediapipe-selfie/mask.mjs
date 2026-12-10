function parameter(value, fallback, min, max) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function describeVideoMask(values = {}) {
  return {
    modelAsset: 'selfie_segmenter_landscape.tflite', modelMetadataAsset: 'model.json',
    inputWidth: 256, inputHeight: 144, foregroundChannel: 0,
    desktopHz: Math.round(parameter(values.desktopHz, 10, 8, 12)),
    mobileHz: Math.round(parameter(values.mobileHz, 7, 6, 8)),
    confidenceThreshold: parameter(values.confidenceThreshold, 0.5, 0.05, 0.95),
    featherRadiusPx: parameter(values.featherRadiusPx, 1.5, 0, 4),
    temporalAlpha: 1, outputFormat: /** @type {const} */ ('r8-alpha'),
  };
}
