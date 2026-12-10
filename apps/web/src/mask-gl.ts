/** A triangle covering the viewport. uv is in GL framebuffer coordinates. */
export function maskProgram(gl: WebGL2RenderingContext, fragment: string) {
  const program = gl.createProgram();
  if (!program) throw new Error('Cannot create a mask program');
  try {
    for (const [type, source] of [
      [gl.VERTEX_SHADER, `#version 300 es
        out vec2 uv;
        void main() {
          uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
          gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
        }`],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('Cannot create a mask shader');
      try {
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'Mask shader compilation failed');
        gl.attachShader(program, shader);
      } finally { gl.deleteShader(shader); }
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'Mask shader link failed');
    return program;
  } catch (error) {
    gl.deleteProgram(program);
    throw error;
  }
}

export function supportsMaskGpu(gl: WebGL2RenderingContext | null) {
  return !!gl && !gl.isContextLost() && !!gl.getExtension('EXT_color_buffer_float')
    && typeof OffscreenCanvas === 'function' && typeof OffscreenCanvas.prototype.transferToImageBitmap === 'function'
    && !!globalThis.crypto?.subtle && typeof WebAssembly === 'object'
    // The pinned module-worker GPU delegate uses WebAssembly SIMD (v128.const).
    && WebAssembly.validate(Uint8Array.of(0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,22,1,20,
      0,253,12,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,11));
}
