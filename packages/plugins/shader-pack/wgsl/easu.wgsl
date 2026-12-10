// AMD FidelityFX FSR1, FP32 EASU. See LICENSE-FSR. Integer taps use edge replication.
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;

const offsets = array<vec2i, 12>(
    vec2i(0,-1), vec2i(1,-1), vec2i(-1,0), vec2i(0,0), vec2i(1,0), vec2i(2,0),
    vec2i(-1,1), vec2i(0,1), vec2i(1,1), vec2i(2,1), vec2i(0,2), vec2i(1,2));

// Direction and gradient-reversal strength of one of the four nearest crosses.
fn estimate(a: f32, b: f32, c: f32, d: f32, e: f32) -> vec3f {
    let dir = vec2f(d-b, e-a);
    let span = max(abs(vec2f(d-c, e-c)), abs(vec2f(c-b, c-a)));
    let len = min(abs(dir) / max(span, vec2f(1e-10)), vec2f(1));
    return vec3f(dir, dot(len, len));
}

@compute @workgroup_size(8, 8)
fn computeMain(@builtin(global_invocation_id) id: vec3u) {
    let size = textureDimensions(dst);
    if (any(id.xy >= size)) { return; }
    let inputSize = textureDimensions(src);
    let pos = (vec2f(id.xy) + 0.5) * vec2f(inputSize) / vec2f(size) - 0.5;
    let pp = fract(pos);
    var color: array<vec3f, 12>;
    var l: array<f32, 12>;
    for (var i = 0u; i < 12u; i++) {
        let p = clamp(vec2i(floor(pos)) + offsets[i], vec2i(0), vec2i(inputSize) - 1);
        color[i] = textureLoad(src, p, 0).rgb;
        l[i] = dot(color[i], vec3f(0.5, 1, 0.5));
    }
    let edge = mix(mix(estimate(l[0],l[2],l[3],l[4],l[7]), estimate(l[1],l[3],l[4],l[5],l[8]), pp.x),
                   mix(estimate(l[3],l[6],l[7],l[8],l[10]), estimate(l[4],l[7],l[8],l[9],l[11]), pp.x), pp.y);
    let norm2 = dot(edge.xy, edge.xy);
    var dir = vec2f(1, 0);
    if (norm2 >= 1.0 / 32768.0) { dir = edge.xy * inverseSqrt(norm2); }
    let len = 0.25 * edge.z * edge.z;
    let stretch = dot(dir, dir) / max(abs(dir.x), abs(dir.y));
    let anisotropy = vec2f(mix(1.0, stretch, len), 1.0 - 0.5 * len);
    let lobe = mix(0.5, 0.21, len);
    var sum = vec4f(0);
    for (var i = 0u; i < 12u; i++) {
        let off = vec2f(offsets[i]) - pp;
        let v = anisotropy * vec2f(dot(off, dir), dot(off, vec2f(-dir.y, dir.x)));
        let d2 = min(dot(v,v), 1.0 / lobe);
        let base = 0.4 * d2 - 1.0;
        let window = lobe * d2 - 1.0;
        let weight = (1.5625 * base * base - 0.5625) * window * window;
        sum += vec4f(color[i], 1) * weight;
    }
    let lo = min(min(color[3], color[4]), min(color[7], color[8]));
    let hi = max(max(color[3], color[4]), max(color[7], color[8]));
    textureStore(dst, id.xy, vec4f(clamp(sum.rgb / sum.a, lo, hi), 1));
}
