#version 300 es
// SPDX-License-Identifier: GPL-3.0-or-later
precision highp float;
precision highp int;
in vec2 uv;
uniform sampler2D picture;
uniform sampler2D earlier;
uniform sampler2D later;
uniform float temporalMix;
uniform float eyeStrength;
out vec4 result;

// Joint bilateral reconstruction at a source pixel, guided by the original full-resolution color.
float depthAt(vec2 p) {
    ivec2 size = textureSize(earlier, 0);
    vec2 grid = clamp(p, 0.0, 1.0) * vec2(size) - 0.5;
    vec2 f = fract(grid);
    vec3 guide = texture(picture, p).rgb;
    float sum = 0.0, weights = 0.0;
    for (int y = 0; y < 2; ++y) {
        for (int x = 0; x < 2; ++x) {
            ivec2 cell = clamp(ivec2(floor(grid)) + ivec2(x, y), ivec2(0), size - 1);
            vec3 delta = texture(picture, (vec2(cell) + 0.5) / vec2(size)).rgb - guide;
            float spatial = (x == 0 ? 1.0 - f.x : f.x) * (y == 0 ? 1.0 - f.y : f.y);
            float w = spatial / (1.0 + 128.0 * dot(delta, delta));
            sum += w * mix(texelFetch(earlier, cell, 0).r, texelFetch(later, cell, 0).r, temporalMix);
            weights += w;
        }
    }
    return sum / weights;
}

void main() {
    // Internal row zero is the first decoder scanline. The EGL window's origin is bottom left.
    vec2 p = vec2(uv.x, 1.0 - uv.y);
    vec2 source = p;
    float eyeShift = 0.024 * eyeStrength;
    if (eyeShift != 0.0) {
        float d = depthAt(p);
        source.x = p.x - eyeShift * (d - 0.5);
        float neighbor = depthAt(source);
        // At a disocclusion stretch the farther sample on this eye's exposed side.
        float warp = abs(d - neighbor) > 0.2 ? min(d, neighbor) : neighbor;
        source.x = p.x - eyeShift * (warp - 0.5);
    }
    result = vec4(texture(picture, source).rgb, 1.0);
}
