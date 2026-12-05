#extension GL_OES_EGL_image_external : require
precision highp float;
uniform samplerExternalOES movie;
uniform mat4 transform;
uniform vec4 eyeRect;
uniform vec2 eyePixels;
uniform float padding;
uniform bool equiAngular;
uniform bool verticalStrip;
varying highp vec3 coordinate;

void main() {
    // Rays point right, up and forward. Atlas coordinates count rows from the top.
    vec3 ray = coordinate, magnitude = abs(ray);
    vec2 cell, face;
    if (magnitude.x >= max(magnitude.y, magnitude.z)) {
        bool right = ray.x > 0.0;
        face = vec2(right ? -ray.z : ray.z, -ray.y) / magnitude.x;
        cell = vec2(equiAngular ? (right ? 2.0 : 0.0) : (right ? 0.0 : 1.0), 0.0);
    } else if (magnitude.y >= magnitude.z) {
        bool up = ray.y > 0.0;
        if (equiAngular) {
            face = vec2(up ? ray.z : -ray.z, -ray.x) / magnitude.y;
            cell = vec2(up ? 2.0 : 0.0, 1.0);
        } else {
            face = vec2(-ray.x, up ? -ray.z : ray.z) / magnitude.y;
            if (verticalStrip) face = -face;
            cell = up ? vec2(2.0, 0.0) : vec2(0.0, 1.0);
        }
    } else {
        bool front = ray.z > 0.0;
        face = vec2(front ? ray.x : -ray.x, -ray.y) / magnitude.z;
        if (equiAngular && !front) face = vec2(-face.y, face.x);
        cell = equiAngular ? vec2(1.0, front ? 0.0 : 1.0) : vec2(front ? 1.0 : 2.0, 1.0);
    }
    vec2 extent, origin;
    vec2 uv = 0.5 + 0.5 * face;
    if (equiAngular) {
        // EAC has two guard pixels on both outer sides and above and below each row.
        extent = vec2((eyePixels.x - 4.0) / 3.0, eyePixels.y / 2.0 - 4.0);
        origin = vec2(2.0 + cell.x * extent.x, 2.0 + cell.y * eyePixels.y / 2.0);
        uv = 0.5 + atan(face) * 0.63661977236758;
    } else if (verticalStrip) {
        // c1x6 stores R, L, U, D, F, B. Each face starts on the next whole pixel row.
        float row = cell.x + 3.0 * cell.y;
        float top = ceil(row * eyePixels.y / 6.0);
        origin = vec2(0.0, top);
        extent = vec2(eyePixels.x, ceil((row + 1.0) * eyePixels.y / 6.0) - top);
    } else {
        vec2 tile = eyePixels / vec2(3.0, 2.0);
        extent = tile - 2.0 * padding;
        origin = cell * tile + padding;
    }
    // Keep bilinear taps in the selected face and eye, including on an exact cube seam.
    vec2 pixels = origin + clamp(uv * extent, vec2(0.5), extent - 0.5);
    vec2 image = pixels / eyePixels;
    vec2 source = eyeRect.xy + eyeRect.zw * vec2(image.x, 1.0 - image.y);
    gl_FragColor = vec4(texture2D(movie, (transform * vec4(source, 0.0, 1.0)).xy).rgb, 1.0);
}
