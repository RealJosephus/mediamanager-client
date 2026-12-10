// Compute equivalent of Anime4K-WebGPU's bilinear residual Overlay.
@group(0) @binding(0) var original: texture_2d<f32>;
@group(0) @binding(1) var residual: texture_2d<f32>;
@group(0) @binding(2) var linearClamp: sampler;
@group(0) @binding(3) var dst: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn computeMain(@builtin(global_invocation_id) id: vec3u) {
    let size = textureDimensions(dst);
    if (any(id.xy >= size)) { return; }
    let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
    let rgb = textureSampleLevel(original, linearClamp, uv, 0.0).rgb + textureLoad(residual, id.xy, 0).rgb;
    textureStore(dst, id.xy, vec4f(clamp(rgb, vec3f(0), vec3f(1)), 1.0));
}
