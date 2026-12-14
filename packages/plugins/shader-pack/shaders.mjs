import labels from './labels.json' with { type: 'json' };

// Fixed 2x reconstructions from the v4 distribution. Layer indices are texture
// dependencies, including the skip connections to earlier feature maps.
function anime(id, name, tier, restore, upscale) {
  const stages = [];
  function add(asset, inputs, scale = 1) {
    stages.push({ asset: 'wgsl/' + asset + '.wgsl', inputs, scale });
    return stages.length - 1;
  }
  const x = add('ClampHighlights/luminationX', ['source']);
  const y = add('ClampHighlights/luminationY', [x]);
  let base = add('ClampHighlights/clamp', ['source', y]);
  const glslAssets = ['glsl/Anime4K_Clamp_Highlights.glsl'];

  function convolution(model, layers, wide) {
    const outputs = [];
    let previous = [base];
    for (let i = 0; i < layers; i++) {
      const kernel = model + '/conv2d' + (i || '') + 'tf';
      const next = [add(kernel, previous)];
      if (wide) next.push(add(kernel + '1', previous));
      outputs.push(...next);
      previous = next;
    }
    return outputs;
  }
  if (restore) {
    const wide = restore.endsWith('VL');
    const features = convolution(restore, wide ? 8 : 7, wide);
    const residual = add(restore + '/output', wide ? features.slice(2) : features);
    base = add('overlay', [base, residual, 'sampler']);
    glslAssets.push('glsl/Anime4K_Restore_CNN_' + ({ CNNM: 'M', CNNVL: 'VL', CNNSoftVL: 'Soft_VL' })[restore] + '.glsl');
  }
  const wide = upscale.endsWith('VL');
  const features = convolution(upscale, 7, wide);
  const last = upscale + '/conv2dlasttf';
  const red = add(last, features);
  const channels = wide ? [red, add(last + '1', features), add(last + '2', features)] : [red, red, red];
  const residual = add('DepthToSpace/depthToSpace', channels, 2);
  add('overlay', [base, residual, 'sampler'], 2);
  glslAssets.push('glsl/Anime4K_Upscale_' + (upscale.startsWith('Denoise') ? 'Denoise_' : '') + 'CNN_x2_' + (wide ? 'VL' : 'M') + '.glsl');
  return { id, name, category: 'upscale', tier, desktopOnly: tier === 'hq', scaleFactor: 2, stages, glslAssets };
}

export function listVideoShaderPasses() {
  const stages = Array.from({ length: 7 }, (_, i) => ({
    asset: 'wgsl/ArtCNN/layer' + i + '.wgsl', inputs: i === 6 ? [5, 0] : [i ? i - 1 : 'source'],
    scale: i === 6 ? 1 : 2, pixelsPerInvocation: i === 6 ? 1 : 2,
  }));
  stages.push({ asset: 'wgsl/ArtCNN/reconstruct.wgsl', inputs: [6, 'source', 'sampler'], scale: 2 });
  return [
    anime('anime4k-fast', 'Anime4K v4 Fast', 'fast', null, 'CNNx2M'),
    anime('anime4k-medium', 'Anime4K v4 Medium', 'medium', 'CNNM', 'CNNx2M'),
    anime('anime4k-hq-a', 'Anime4K v4 HQ · Mode A', 'hq', 'CNNVL', 'CNNx2VL'),
    anime('anime4k-hq-b', 'Anime4K v4 HQ · Mode B', 'hq', 'CNNSoftVL', 'CNNx2VL'),
    anime('anime4k-hq-c', 'Anime4K v4 HQ · Mode C', 'hq', null, 'DenoiseCNNx2VL'),
    { id: 'fsr1', name: 'AMD FSR 1.0', category: 'upscale', tier: 'fast', scaleFactor: 2,
      glslAsset: 'glsl/FSR.glsl', stages: [
        { asset: 'wgsl/easu.wgsl', inputs: ['source'], scale: 2 },
        { asset: 'wgsl/rcas.wgsl', inputs: [0], scale: 2 },
      ] },
    { id: 'artcnn', name: 'ArtCNN C4F16', category: 'upscale', tier: 'hq', desktopOnly: true,
      scaleFactor: 2, glslAsset: 'glsl/ArtCNN_C4F16.glsl', stages },
    { id: 'deband', name: 'Deband', localizedNames: labels.deband, category: 'deband', tier: 'fast', scaleFactor: 1,
      glslAsset: 'glsl/Deband.glsl', stages: [{ asset: 'wgsl/deband.wgsl', inputs: ['source', 'sampler', 'frame'] }] },
  ].map(pass => ({ ...pass, hdrDowngradeToSdr: true }));
}
