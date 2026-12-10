import { maskProgram } from './mask-gl';
import type { MaskRect } from './video-mask-plan';

const destinationOut = `#version 300 es
  precision highp float;
  in vec2 uv;
  uniform vec4 imageRect;
  uniform vec2 viewport;
  uniform sampler2D previousMask;
  uniform sampler2D currentMask;
  uniform float fraction;
  out vec4 color;
  void main() {
    vec2 position = (vec2(uv.x, 1.0 - uv.y) * viewport - imageRect.xy) / imageRect.zw;
    if (any(lessThan(position, vec2(0))) || any(greaterThan(position, vec2(1)))) discard;
    float coverage = mix(texture(previousMask, position).r, texture(currentMask, position).r, fraction);
    color = vec4(0, 0, 0, coverage);
  }`;

/** Two R8 frames remain on the overlay GPU. Blending removes only premultiplied glyph pixels. */
export function createMaskCompositor(gl: WebGL2RenderingContext, width: number, height: number) {
  const program = maskProgram(gl, destinationOut);
  const textures: WebGLTexture[] = [];
  function close() {
    for (const texture of textures) gl.deleteTexture(texture);
    gl.deleteProgram(program);
  }
  try {
    gl.useProgram(program);
    for (const [unit, name] of ['previousMask', 'currentMask'].entries()) {
      const texture = gl.createTexture();
      if (!texture) throw new Error('Cannot allocate a mask texture');
      textures.push(texture);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(gl.getUniformLocation(program, name), unit);
    }
    const imageRect = gl.getUniformLocation(program, 'imageRect'), viewport = gl.getUniformLocation(program, 'viewport');
    const fraction = gl.getUniformLocation(program, 'fraction');
    let current = 0, latest = NaN, interval = 0;
    return {
      push(image: ImageBitmap, pts: number, temporalAlpha: number) {
        if (image.width !== width || image.height !== height) throw new Error('Mask dimensions changed');
        current = 1 - current;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, textures[current]!);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RED, gl.UNSIGNED_BYTE, image);
        interval = Number.isFinite(latest) ? Math.max(0, pts - latest) * temporalAlpha : 0;
        latest = pts;
      },
      render(rect: MaskRect, viewportWidth: number, viewportHeight: number, time: number) {
        gl.useProgram(program);
        gl.uniform4f(imageRect, ...rect);
        gl.uniform2f(viewport, viewportWidth, viewportHeight);
        gl.uniform1f(fraction, interval > 0 ? Math.min(1, Math.max(0, (time - latest) / interval)) : 1);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, textures[1 - current]!);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, textures[current]!);
        gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.activeTexture(gl.TEXTURE0);
      },
      close,
    };
  } catch (error) { close(); throw error; }
}
