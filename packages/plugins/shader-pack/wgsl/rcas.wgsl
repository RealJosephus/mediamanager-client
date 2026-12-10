// AMD FidelityFX FSR1, FP32 RCAS, 0.2 stops. See LICENSE-FSR.
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;

fn rgb(pos: vec2i) -> vec3f {
    return textureLoad(src, clamp(pos, vec2i(0), vec2i(textureDimensions(src)) - 1), 0).rgb;
}

@compute @workgroup_size(8, 8)
fn computeMain(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= textureDimensions(dst))) { return; }
    let p = vec2i(id.xy);
    let b = rgb(p + vec2i(0,-1)); let d = rgb(p + vec2i(-1,0)); let e = rgb(p);
    let f = rgb(p + vec2i(1,0)); let h = rgb(p + vec2i(0,1));
    let lo = min(min(b,d), min(f,h));
    let hi = max(max(b,d), max(f,h));
    let hitMin = min(lo,e) / max(4.0 * hi, vec3f(1e-8));
    let hitMax = (1.0 - max(hi,e)) / min(4.0 * lo - 4.0, vec3f(-1e-8));
    let limit = max(-hitMin, hitMax);
    let lobe = clamp(max(limit.r, max(limit.g, limit.b)), -0.1875, 0.0) * exp2(-0.2);
    textureStore(dst, p, vec4f((e + lobe * (b+d+f+h)) / (1.0 + 4.0*lobe), 1));
}
