// Port of Niklas Haas's deband.glsl. Four stochastic refinements in one GPU pass.
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var linearClamp: sampler;
@group(0) @binding(2) var<uniform> frame: u32;
@group(0) @binding(3) var dst: texture_storage_2d<rgba16float, write>;

fn permute(x: f32) -> f32 {
    let p = (34.0 * x + 1.0) * x;
    return p - floor(p / 289.0) * 289.0;
}
fn random(h: f32) -> f32 { return fract(h / 41.0); }

@compute @workgroup_size(8, 8)
fn computeMain(@builtin(global_invocation_id) id: vec3u) {
    let size = textureDimensions(dst);
    if (any(id.xy >= size)) { return; }
    let uv = (vec2f(id.xy) + 0.5) / vec2f(size);
    let seed = fract(f32(frame % 4096u) * 0.61803399);
    var h = permute(permute(permute(uv.x + 1.0) + uv.y + 1.0) + seed + 1.0);
    var col = textureLoad(src, id.xy, 0).rgb;
    for (var i = 1; i <= 4; i++) {
        let radius = random(h) * f32(i * 8) / vec2f(size);
        h = permute(h);
        let angle = random(h) * 6.2831853;
        h = permute(h);
        let d = vec2f(cos(angle), sin(angle));
        let q = vec2f(-d.y, d.x);
        let avg = 0.25 * (textureSampleLevel(src, linearClamp, uv + radius*d, 0).rgb
                        + textureSampleLevel(src, linearClamp, uv - radius*d, 0).rgb
                        + textureSampleLevel(src, linearClamp, uv + radius*q, 0).rgb
                        + textureSampleLevel(src, linearClamp, uv - radius*q, 0).rgb);
        col = select(avg, col, abs(col - avg) > vec3f(64.0 / (f32(i) * 16384.0)));
    }
    let grain = vec3f(random(h), random(permute(h)), random(permute(permute(h)))) - 0.5;
    textureStore(dst, id.xy, vec4f(col + (48.0 / 8192.0) * grain, 1));
}
