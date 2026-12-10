import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

test('the headset shaders unpack inverse depth and shift the original picture in opposite eye directions', async t => {
  const asset = name => readFile(new URL('../../packages/plugins/zipdepth/' + name, import.meta.url), 'utf8');
  const [scene, normalize, dibr] = await Promise.all([asset('scene.frag'), asset('normalize.frag'), asset('dibr.frag')]);
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const result = await page.evaluate(({ scene, normalize, dibr }) => {
    const canvas = document.createElement('canvas');
    const width = canvas.width = 256, height = canvas.height = 8;
    const gl = canvas.getContext('webgl2', { antialias: false });
    if (!gl) throw Error('WebGL 2 is required for the GLES shader fixture');
    gl.disable(gl.DITHER);
    function program(fragment) {
      const id = gl.createProgram();
      for (const [type, source] of [[gl.VERTEX_SHADER, `#version 300 es
        out vec2 uv;
        void main() { uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0); }`],
      [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source); gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
        gl.attachShader(id, shader);
      }
      gl.linkProgram(id);
      if (!gl.getProgramParameter(id, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(id));
      return id;
    }
    function texture(w, h, data, filter = gl.NEAREST) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      for (const key of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, key, filter);
      for (const key of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, key, gl.CLAMP_TO_EDGE);
      return tex;
    }
    function bind(prog, key, unit, tex) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(prog, key), unit);
    }
    function draw(w, h) {
      gl.viewport(0, 0, w, h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const frame = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      if (gl.getError() !== gl.NO_ERROR) throw Error('Cannot render depth fixture');
      return frame;
    }
    const histogram = program(scene), norm = program(normalize), stereo = program(dibr);
    const dark = new Uint8Array(16 * 9 * 4);
    const changed = dark.slice();
    changed.fill(255, changed.length / 2);
    const oldGrid = texture(16, 9, dark), newGrid = texture(16, 9, changed);
    gl.useProgram(histogram);
    bind(histogram, 'currentGrid', 0, newGrid); bind(histogram, 'previousGrid', 1, oldGrid);
    const bins = [...draw(17, 1)].filter((_, i) => i % 4 === 0);
    const packed = texture(2, 1, new Uint8Array([0, 0x3c, 0, 0x40, 0, 0x42, 0, 0x44])); // 1, 2, 3, 4.
    const normalized = texture(4, 1, null), previous = texture(4, 1, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, normalized, 0);
    gl.useProgram(norm);
    bind(norm, 'packedDepth', 0, packed); bind(norm, 'previousDepth', 1, previous);
    gl.uniform2f(gl.getUniformLocation(norm, 'depthRange'), 1, 4);
    const levels = [...draw(4, 1)].filter((_, i) => i % 4 === 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const color = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      color.set([x, y * 30, 60, 255], (y * width + x) * 4);
    }
    const rgb = texture(width, height, color, gl.LINEAR);
    gl.useProgram(stereo);
    bind(stereo, 'picture', 0, rgb); bind(stereo, 'earlier', 1, normalized); bind(stereo, 'later', 2, normalized);
    function eye(strength) {
      gl.uniform1f(gl.getUniformLocation(stereo, 'eyeStrength'), strength);
      const frame = draw(width, height);
      // Sample opposite depth extremes and both vertical edges.
      return [frame[16 * 4], frame[240 * 4], frame[1], frame[(height - 1) * width * 4 + 1]];
    }
    return { bins, levels, mono: eye(0), left: eye(1), right: eye(-1) };
  }, { scene, normalize, dibr });
  assert.deepEqual(result.bins.slice(0, 16), [72, ...Array(14).fill(0), 72]);
  assert.ok(Math.abs(result.bins[16] - 127.5) <= 0.5);
  assert.deepEqual(result.levels, [0, 85, 170, 255]);
  assert.deepEqual(result.mono, [16, 240, 210, 0]);
  assert.ok(result.left[0] > result.mono[0] && result.left[1] < result.mono[1]);
  assert.ok(result.right[0] < result.mono[0] && result.right[1] > result.mono[1]);
});
