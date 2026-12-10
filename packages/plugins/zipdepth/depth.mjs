// The vulkanFp16 host loads the Meteor ncnn graph with its already unpacked inverse-depth output.
export function describeSpatialDepth() {
  return {
    modelMetadataAsset: 'model.json', preprocessShaderAsset: 'rgb.comp',
    sceneShaderAsset: 'scene.frag', normalizeShaderAsset: 'normalize.frag', dibrShaderAsset: 'dibr.frag',
    inputWidth: 512, inputHeight: 288, inputLayout: 'nchw', outputLayout: 'nchw-direct',
    relativeInverseDepth: true, sceneCutReset: true, targetDelayFrames: 1,
  };
}
