#extension GL_OES_EGL_image_external : require
precision highp float;
uniform samplerExternalOES movie;
uniform mat4 transform;
uniform vec4 eyeRect;
uniform vec2 eyePixels, scale;
varying highp vec3 coordinate;

void main() {
    vec2 inset = 0.5 / eyePixels;
    vec2 uv = clamp(0.5 + coordinate.xy * scale, inset, 1.0 - inset);
    vec2 source = eyeRect.xy + eyeRect.zw * uv;
    gl_FragColor = coordinate.z > 1.00001 ? vec4(0.0, 0.0, 0.0, 1.0)
        : vec4(texture2D(movie, (transform * vec4(source, 0.0, 1.0)).xy).rgb, 1.0);
}
