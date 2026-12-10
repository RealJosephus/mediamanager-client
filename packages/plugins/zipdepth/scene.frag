#version 300 es
// SPDX-License-Identifier: GPL-3.0-or-later
precision highp float;
precision highp int;
uniform sampler2D currentGrid;
uniform sampler2D previousGrid;
out vec4 result;

// Sixteen luma-bin counts and one spatial RGB difference, reduced from the two 16 x 9 grids.
void main() {
    int bin = int(gl_FragCoord.x);
    float sum = 0.0;
    for (int y = 0; y < 9; ++y) {
        for (int x = 0; x < 16; ++x) {
            ivec2 at = ivec2(x, y);
            vec3 color = texelFetch(currentGrid, at, 0).rgb;
            if (bin == 16) {
                sum += dot(abs(color - texelFetch(previousGrid, at, 0).rgb), vec3(1.0 / 3.0));
            } else {
                float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
                if (bin == min(15, int(luma * 16.0))) sum += 1.0;
            }
        }
    }
    result = vec4(sum / (bin == 16 ? 144.0 : 255.0), 0.0, 0.0, 1.0);
}
