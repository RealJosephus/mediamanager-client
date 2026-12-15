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
  uniform bool snapshot;
  out vec4 color;
  void main() {
    vec2 position = snapshot ? uv : (vec2(uv.x, 1.0 - uv.y) * viewport - imageRect.xy) / imageRect.zw;
    if (any(lessThan(position, vec2(0))) || any(greaterThan(position, vec2(1)))) discard;
    float old = texture(previousMask, position).r;
    float sampleValue = texture(currentMask, position).r;
    // Dampen small fluctuations along feathered edges. Large changes track moving silhouettes.
    float response = mix(0.32, 1.0, smoothstep(0.14, 0.62, abs(old - sampleValue)));
    float coverage = fraction < 0.0 ? sampleValue : mix(old, sampleValue, fraction * response);
    color = snapshot ? vec4(coverage, 0, 0, 1) : vec4(0, 0, 0, coverage);
  }`;

/** Keep the displayed mask at model resolution on the GPU, including interrupted blends. */
export function createMaskCompositor(gl: WebGL2RenderingContext, width: number, height: number) {
  const program = maskProgram(gl, destinationOut);
  const textures: WebGLTexture[] = [];
  const history = gl.createFramebuffer();
  function close() {
    gl.deleteFramebuffer(history);
    for (const texture of textures) gl.deleteTexture(texture);
    gl.deleteProgram(program);
  }
  try {
    if (!history) throw new Error('Cannot allocate mask history');
    gl.useProgram(program);
    for (let i = 0; i < 3; i++) {
      const texture = gl.createTexture();
      if (!texture) throw new Error('Cannot allocate a mask texture');
      textures.push(texture);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    gl.uniform1i(gl.getUniformLocation(program, 'previousMask'), 0);
    gl.uniform1i(gl.getUniformLocation(program, 'currentMask'), 1);
    const imageRect = gl.getUniformLocation(program, 'imageRect'), viewport = gl.getUniformLocation(program, 'viewport');
    const fraction = gl.getUniformLocation(program, 'fraction');
    const snapshot = gl.getUniformLocation(program, 'snapshot');
    let previous = 0, latest = NaN, started = 0, interval = 0;
    function bind(time: number, save: boolean) {
      gl.useProgram(program);
      gl.uniform1i(snapshot, Number(save));
      gl.uniform1f(fraction, interval > 0 ? Math.min(1, Math.max(0, (time - started) / interval)) : -1);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textures[previous]!);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, textures[2]!);
    }
    return {
      push(image: ImageBitmap, pts: number, temporalAlpha: number, mediaTime: number) {
        if (image.width !== width || image.height !== height) throw new Error('Mask dimensions changed');
        const blend = pts > latest && temporalAlpha > 0;
        const received = Math.max(pts, mediaTime);
        if (blend) {
          bind(received, true);
          previous = 1 - previous;
          gl.bindFramebuffer(gl.FRAMEBUFFER, history);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, textures[previous]!, 0);
          gl.viewport(0, 0, width, height);
          gl.disable(gl.BLEND);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.enable(gl.BLEND);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, textures[2]!);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RED, gl.UNSIGNED_BYTE, image);
        // A slow inference must not consume the entire transition before its first draw.
        const duration = (pts - latest) * temporalAlpha;
        started = received;
        interval = blend ? Math.max(duration * 0.5, duration - (started - pts)) : 0;
        latest = pts;
      },
      render(rect: MaskRect, viewportWidth: number, viewportHeight: number, time: number) {
        bind(time, false);
        gl.uniform4f(imageRect, ...rect);
        gl.uniform2f(viewport, viewportWidth, viewportHeight);
        gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.activeTexture(gl.TEXTURE0);
      },
      close,
    };
  } catch (error) { close(); throw error; }
}
