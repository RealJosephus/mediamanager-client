import type { ShaderPlan } from '@mediamanager/host-core/video-shaders';

const vertex = `
struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f }
@vertex fn vertexMain(@builtin(vertex_index) i: u32) -> Vertex {
    let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
    return Vertex(vec4f(uv * vec2f(2,-2) + vec2f(-1,1), 0, 1), uv);
}`;

/** Compile only the selected graph. All intermediate images stay on the GPU. */
export async function compileShaderGraph(device: GPUDevice, plan: ShaderPlan, signal: AbortSignal,
  packaged?: ReadonlyMap<string, string>) {
  const kernels = new Map<string, Promise<GPUComputePipeline>>();
  async function source(asset: string) {
    // A site document must never resolve paths relative to its own origin.
    if (packaged) {
      const code = packaged.get(asset);
      if (!code) throw new Error('Missing packaged shader');
      return code;
    }
    const path = ['plugins', plan.pluginId, ...asset.split('/')].map(encodeURIComponent).join('/');
    const response = await fetch(new URL(path, document.baseURI), { signal, redirect: 'error' });
    if (!response.ok) throw new Error('Shader asset unavailable');
    return response.text();
  }
  function kernel(asset: string) {
    let cached = kernels.get(asset);
    if (!cached) {
      cached = (async () => {
        const code = await source(asset);
        signal.throwIfAborted();
        const module = device.createShaderModule({ code, label: asset });
        return device.createComputePipelineAsync({ label: asset, layout: 'auto', compute: { module, entryPoint: 'computeMain' } });
      })();
      kernels.set(asset, cached);
    }
    return cached;
  }
  const stages = await Promise.all(plan.stages.map(stage => kernel(stage.asset)));
  signal.throwIfAborted();
  function blit(format: GPUTextureFormat, external: boolean) {
    const type = external ? 'texture_external' : 'texture_2d<f32>';
    const read = external ? 'textureSampleBaseClampToEdge(image, s, uv)' : 'textureSample(image, s, uv)';
    const module = device.createShaderModule({ code: vertex + `
@group(0) @binding(0) var image: ${type};
@group(0) @binding(1) var s: sampler;
@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f { return vec4f(${read}.rgb, 1); }` });
    return device.createRenderPipelineAsync({ layout: 'auto', vertex: { module }, fragment: { module, targets: [{ format }] } });
  }
  const format = navigator.gpu.getPreferredCanvasFormat();
  const [importVideo, output] = await Promise.all([blit('rgba16float', true), blit(format, false)]);
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
  const frame = plan.stages.some(s => s.inputs.includes('frame'))
    ? device.createBuffer({ size: 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }) : undefined;
  function imageGroup(pipeline: GPURenderPipeline, image: GPUExternalTexture | GPUTextureView) {
    return device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: image }, { binding: 1, resource: sampler }] });
  }
  function render(encoder: GPUCommandEncoder, dest: GPUTextureView, pipeline: GPURenderPipeline, group: GPUBindGroup) {
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: dest, loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.draw(3); pass.end();
  }
  return { format, allocate(width: number, height: number, budgetBytes = 512 * 1024 * 1024) {
    const textures: GPUTexture[] = [];
    let bytes = 0;
    function texture(scale: number) {
      if (Math.max(width,height) * scale > device.limits.maxTextureDimension2D) throw new Error('Shader texture too large');
      bytes += width * height * scale * scale * 8;
      if (bytes > budgetBytes) throw new Error('Shader graph exceeds the video memory budget');
      const t = device.createTexture({ size: [width * scale, height * scale], format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST });
      textures.push(t);
      return t;
    }
    const source = texture(1), sourceView = source.createView();
    // Recycle a scratch texture after its last reader. Residual/skip connections
    // keep their original texture alive as long as any later layer needs it.
    const lastUse = plan.stages.map((_, i) => plan.stages.reduce((last, s, j) => s.inputs.includes(i) ? j : last, i));
    const pool: { view: GPUTextureView; scale: number; until: number }[] = [];
    const views: GPUTextureView[] = [];
    const dispatch = plan.stages.map((s, i) => {
      const scale = s.scale ?? 1;
      let slot = pool.find(p => p.scale === scale && p.until < i);
      if (!slot) { slot = { view: texture(scale).createView(), scale, until: i }; pool.push(slot); }
      slot.until = lastUse[i]!;
      views.push(slot.view);
      const resources = s.inputs.map((input): GPUBindingResource => {
        if (input === 'source') return sourceView;
        if (input === 'sampler') return sampler;
        if (input === 'frame') return { buffer: frame! };
        return views[input]!;
      });
      resources.push(slot.view);
      const pipeline = stages[i]!;
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
        entries: resources.map((resource, binding) => ({ binding, resource })) });
      const tile = 8 * (s.pixelsPerInvocation ?? 1);
      return { pipeline, group, x: Math.ceil(width * scale / tile), y: Math.ceil(height * scale / tile) };
    });
    const outputGroup = imageGroup(output, views[views.length - 1]!);
    const scale = plan.stages[plan.stages.length - 1]!.scale ?? 1;
    let serial = 0;
    return { width, height, outputWidth: width * scale, outputHeight: height * scale,
      draw(input: HTMLVideoElement | HTMLCanvasElement, context: GPUCanvasContext) {
        const encoder = device.createCommandEncoder();
        if (input instanceof HTMLVideoElement) {
          const external = device.importExternalTexture({ source: input, colorSpace: 'srgb' });
          render(encoder, sourceView, importVideo, imageGroup(importVideo, external));
        } else {
          device.queue.copyExternalImageToTexture({ source: input }, { texture: source, colorSpace: 'srgb' }, [width, height]);
        }
        if (frame) device.queue.writeBuffer(frame, 0, new Uint32Array([serial++]));
        // Each layer has a separate usage scope (storage output becomes sampled input).
        for (const job of dispatch) {
          const pass = encoder.beginComputePass();
          pass.setPipeline(job.pipeline); pass.setBindGroup(0, job.group); pass.dispatchWorkgroups(job.x, job.y); pass.end();
        }
        render(encoder, context.getCurrentTexture().createView(), output, outputGroup);
        device.queue.submit([encoder.finish()]);
      },
      destroy() { for (const t of textures) t.destroy(); },
    };
  } };
}
