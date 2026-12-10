// C4F16 depth-to-space. Replace luma, retaining the source chroma at the new size.
@group(0) @binding(0) var features: texture_2d<f32>;
@group(0) @binding(1) var original: texture_2d<f32>;
@group(0) @binding(2) var linearClamp: sampler;
@group(0) @binding(3) var dst: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn computeMain(@builtin(global_invocation_id) id: vec3u) {
    let size = textureDimensions(dst);
    if (any(id.xy >= size)) { return; }
    let y = clamp(textureLoad(features, id.xy / 2u, 0)[(id.y % 2u) * 2u + id.x % 2u], 0.0, 1.0);
    let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
    let rgb = textureSampleLevel(original, linearClamp, uv, 0.0).rgb;
    textureStore(dst, id.xy, vec4f(rgb + (y - dot(rgb, vec3f(0.2126, 0.7152, 0.0722))), 1.0));
}
