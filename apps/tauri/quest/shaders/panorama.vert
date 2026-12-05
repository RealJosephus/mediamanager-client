attribute vec2 position;
attribute vec3 mapping;
varying highp vec3 coordinate;

void main() {
    gl_Position = vec4(position, 0.0, 1.0);
    coordinate = mapping;
}
