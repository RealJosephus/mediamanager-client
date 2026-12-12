#version 300 es
// SPDX-License-Identifier: GPL-3.0-or-later
precision highp float;
precision highp int;
uniform highp sampler2D packedDepth;
uniform sampler2D previousDepth;
uniform vec2 depthRange;
uniform bool hasHistory;
out vec4 result;

void main() {
    ivec2 at = ivec2(gl_FragCoord.xy);
    vec4 pair = texelFetch(packedDepth, ivec2(at.x / 2, at.y), 0);
    uvec2 bytes = uvec2(round(255.0 * ((at.x & 1) == 0 ? pair.rg : pair.ba)));
    float raw = unpackHalf2x16(bytes.x | (bytes.y << 8u)).x;
    float span = depthRange.y - depthRange.x;
    float value = span > 1e-5 && !isnan(raw) && !isinf(raw)
        ? clamp((raw - depthRange.x) / span, 0.0, 1.0) : 0.5;
    if (hasHistory) {
        float previous = texelFetch(previousDepth, at, 0).r;
        value = mix(value, previous, 0.2 * (1.0 - smoothstep(0.03, 0.15, abs(value - previous))));
    }
    result = vec4(value, 0.0, 0.0, 1.0);
}
