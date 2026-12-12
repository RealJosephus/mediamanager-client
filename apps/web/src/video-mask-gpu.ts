import { workerDigest } from './worker-digest';
import { ImageSegmenter } from '@mediapipe/tasks-vision';
import wasmLoaderPath from '@mediapipe/tasks-vision/vision_wasm_module_internal.js?url&no-inline';
import wasmBinaryPath from '@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url&no-inline';
import { maskProgram, supportsMaskGpu } from './mask-gl';
import type { MaskPlan } from './video-mask-plan';

async function localAsset(base: URL, path: string, signal: AbortSignal) {
  const url = new URL(path, base);
  if (!url.href.startsWith(base.href) || url.origin !== self.location.origin) throw new Error('Invalid local mask asset');
  const response = await fetch(url, { signal, credentials: 'omit', redirect: 'error' });
  if (!response.ok) throw new Error('Mask asset unavailable');
  return response;
}

async function verifiedWeights(plan: MaskPlan, base: URL, signal: AbortSignal) {
  const inventory = await (await localAsset(base, plan.modelMetadataAsset, signal)).json();
  const { bytes, sha256, input, output } = inventory;
  const channels = output?.shape?.[3];
  if (inventory.file !== plan.modelAsset || !Number.isSafeInteger(bytes) || bytes < 8 || bytes > 64 * 1024 * 1024
    || !/^[a-f0-9]{64}$/.test(sha256) || input?.layout !== 'NHWC' || output?.layout !== 'NHWC'
    || input.shape?.join(',') !== [1, plan.inputHeight, plan.inputWidth, 3].join(',')
    || output.shape?.length !== 4 || output.shape[0] !== 1 || !Number.isInteger(channels)
    || plan.foregroundChannel >= channels) throw new Error('Invalid mask model inventory');
  const response = await localAsset(base, plan.modelAsset, signal);
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength !== bytes) throw new Error('Incomplete mask weights');
  const hash = await workerDigest(new Uint8Array(buffer));
  if (Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('') !== sha256) throw new Error('Mask weights failed verification');
  return new Uint8Array(buffer);
}

const feather = `#version 300 es
  precision highp float;
  in vec2 uv;
  uniform sampler2D confidence;
  uniform float threshold;
  uniform vec2 radius;
  out vec4 color;
  void main() {
    vec2 position = vec2(uv.x, 1.0 - uv.y);
    float sum = 0.0;
    for (int y = -1; y <= 1; ++y) {
      for (int x = -1; x <= 1; ++x) {
        float weight = float((2 - abs(x)) * (2 - abs(y)));
        float p = texture(confidence, position + vec2(x,y) * radius).r;
        sum += weight * smoothstep(threshold - 0.02, threshold + 0.02, p);
      }
    }
    color = vec4(sum / 16.0, 0.0, 0.0, 1.0);
  }`;

/** Each executor owns its WASM graph and GL context. Media pixels never enter a plugin. */
export async function openGpuMask(plan: MaskPlan, assetRoot: string, signal: AbortSignal) {
  const base = new URL('plugins/' + plan.pluginId + '/', assetRoot);
  const weights = await verifiedWeights(plan, base, signal);
  signal.throwIfAborted();
  const canvas = new OffscreenCanvas(plan.inputWidth, plan.inputHeight);
  const gl = canvas.getContext('webgl2', { alpha: false, depth: false, antialias: false });
  if (!gl || !supportsMaskGpu(gl)) {
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    throw new Error('GPU segmentation unavailable');
  }
  let graph: ImageSegmenter | undefined;
  let program: WebGLProgram | undefined;
  function close() {
    try { graph?.close(); } finally {
      graph = undefined;
      if (program) gl!.deleteProgram(program);
      program = undefined;
      gl!.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }
  try {
    graph = await ImageSegmenter.createFromOptions({ wasmLoaderPath, wasmBinaryPath }, {
      canvas, runningMode: 'IMAGE', baseOptions: { modelAssetBuffer: weights, delegate: 'GPU' },
      outputConfidenceMasks: true, outputCategoryMask: false,
    });
    signal.throwIfAborted();
    program = maskProgram(gl, feather);
    const threshold = gl.getUniformLocation(program, 'threshold'), radius = gl.getUniformLocation(program, 'radius');
    return {
      infer(frame: ImageBitmap): ImageBitmap {
        if (gl.isContextLost() || frame.width !== plan.inputWidth || frame.height !== plan.inputHeight) throw new Error('Invalid mask frame');
        let output: ImageBitmap | undefined;
        // The delegate owns this texture only until the callback returns.
        graph!.segment(frame, result => {
          const mask = result.confidenceMasks?.[plan.foregroundChannel];
          if (!mask?.hasWebGLTexture()) throw new Error('GPU confidence texture unavailable');
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.bindVertexArray(null);
          gl.viewport(0, 0, frame.width, frame.height);
          gl.disable(gl.BLEND);
          gl.disable(gl.SCISSOR_TEST);
          gl.disable(gl.DEPTH_TEST);
          gl.colorMask(true, true, true, true);
          gl.useProgram(program!);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, mask.getAsWebGLTexture());
          gl.uniform1f(threshold, plan.confidenceThreshold);
          gl.uniform2f(radius, plan.featherRadiusPx / mask.width, plan.featherRadiusPx / mask.height);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          output = canvas.transferToImageBitmap();
        });
        if (!output) throw new Error('No mask returned');
        return output;
      },
      close,
    };
  } catch (error) { close(); throw error; }
}
