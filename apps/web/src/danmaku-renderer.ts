import type { CommentLayout } from '@mediamanager/app-state/danmaku';
import type { DanmakuComment } from '@mediamanager/plugin-sdk';
import { danmakuFont, commentTimeline, isFixedComment, type CommentClock, type CommentFrame, type PlacedComment } from './danmaku-layout.ts';
import { supportsMaskGpu } from './mask-gl';
import { createMaskCompositor } from './video-mask-compositor';
import type { MaskOverlayUpdate, MaskRect } from './video-mask-plan';

type Surface = HTMLCanvasElement | OffscreenCanvas;
type Brush = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type RenderUpdate =
  | { type: 'size'; width: number; height: number; scale: number }
  | { type: 'comments'; comments: readonly DanmakuComment[]; appearance?: CommentLayout }
  | ({ type: 'time'; mediaTime: number; maskMode?: CommentClock['maskMode'] } & CommentFrame)
  | MaskOverlayUpdate;

export function paint(brush: Brush, cue: PlacedComment, x: number, y: number, font: number) {
  brush.font = '600 ' + font + 'px sans-serif';
  brush.textBaseline = 'middle';
  brush.lineJoin = 'round';
  brush.lineWidth = 3;
  brush.strokeStyle = '#141414';
  brush.fillStyle = cue.comment.color && /^#[\da-f]{6}$/i.test(cue.comment.color) ? cue.comment.color : '#ffffff';
  const textWidth = Math.max(1, cue.width - 6);
  brush.strokeText(cue.comment.text, x + 3, y, textWidth);
  brush.fillText(cue.comment.text, x + 3, y, textWidth);
}

function textCompositor(gl: WebGL2RenderingContext, raster: Surface, brush: Brush) {
  const program = gl.createProgram()!;
  function attach(type: number, source: string) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  attach(gl.VERTEX_SHADER, `#version 300 es
    uniform vec4 rect;
    uniform vec2 viewport;
    out vec2 uv;
    void main() {
      uv = vec2(gl_VertexID & 1, gl_VertexID >> 1);
      vec2 position = (rect.xy + uv * rect.zw) / viewport;
      gl_Position = vec4(position * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
    }`);
  attach(gl.FRAGMENT_SHADER, `#version 300 es
    precision mediump float;
    in vec2 uv;
    uniform sampler2D glyphs;
    out vec4 color;
    void main() { color = texture(glyphs, uv); }`);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { gl.deleteProgram(program); throw new Error('renderer'); }
  gl.useProgram(program);
  const rect = gl.getUniformLocation(program, 'rect'), viewport = gl.getUniformLocation(program, 'viewport');
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  const textures = new Map<PlacedComment, WebGLTexture>();
  return {
    render(active: ReturnType<ReturnType<typeof commentTimeline>['visible']>, width: number, height: number, scale: number,
      font: number, lineHeight: number, maskMode: CommentClock['maskMode'], applyMask?: () => void) {
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.uniform2f(viewport, width, height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const keep = new Set(active.map(row => row.cue));
      for (const [cue, texture] of textures) {
        if (!keep.has(cue)) { gl.deleteTexture(texture); textures.delete(cue); }
      }
      const draw = ({ cue, x }: typeof active[number]) => {
        let texture = textures.get(cue);
        if (!texture) {
          raster.width = Math.max(1, Math.ceil(cue.width * scale));
          raster.height = Math.ceil(lineHeight * scale);
          brush.setTransform(scale, 0, 0, scale, 0, 0);
          paint(brush, cue, 0, lineHeight / 2, font);
          texture = gl.createTexture()!;
          textures.set(cue, texture);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, raster);
        } else gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform4f(rect, x, cue.y, cue.width, lineHeight);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      };
      // Both passes share the same lanes and glyph cache. Only the order of compositing changes.
      if (applyMask && maskMode === 'scroll') {
        for (const row of active) if (!isFixedComment(row.cue.comment)) draw(row);
        applyMask();
        gl.useProgram(program);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        for (const row of active) if (isFixedComment(row.cue.comment)) draw(row);
      } else {
        for (const row of active) draw(row);
        applyMask?.();
      }
    },
    close() {
      for (const texture of textures.values()) gl.deleteTexture(texture);
      gl.deleteProgram(program);
    },
  };
}

export function createDanmakuRenderer(surface: Surface, preferGpu: boolean) {
  const raster = typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
  const brush = raster.getContext('2d') as Brush | null;
  if (!brush) throw new Error('renderer');
  const gl = preferGpu && surface.getContext('webgl2', { alpha: true, antialias: false, depth: false }) as WebGL2RenderingContext | null;
  const gpu = gl ? textCompositor(gl, raster, brush) : undefined;
  let mask: ReturnType<typeof createMaskCompositor> | undefined;
  let maskRect: MaskRect | null = null, mediaTime = 0;
  const canvas = gpu ? undefined : surface.getContext('2d') as Brush | null;
  if (!gpu && !canvas) throw new Error('renderer');
  let width = 1, height = 1, scale = 1;
  let frame: Extract<RenderUpdate, { type: 'time' }> | undefined;
  let hasVisibleText = false;
  let comments: readonly DanmakuComment[] = [];
  let appearance: CommentLayout | undefined;
  let layout = commentTimeline([], width, height, () => 0);
  return {
    supportsMask: !!gl && supportsMaskGpu(gl),
    update(update: RenderUpdate) {
      if (update.type === 'time') {
        frame = update;
        mediaTime = update.mediaTime;
      } else if (update.type === 'mask') {
        try {
          if (gl) {
            mask ??= createMaskCompositor(gl, update.image.width, update.image.height);
            mask.push(update.image, update.pts, update.temporalAlpha, mediaTime);
            maskRect = update.rect;
          }
        } finally { update.image.close(); }
      } else if (update.type === 'mask-rect') maskRect = update.rect;
      else if (update.type === 'mask-clear') { mask?.close(); mask = undefined; maskRect = null; }
      else {
        if (update.type === 'size') {
          ({ width, height, scale } = update);
          surface.width = Math.max(1, Math.round(width * scale));
          surface.height = Math.max(1, Math.round(height * scale));
        } else { comments = update.comments; appearance = update.appearance; }
        brush.font = '600 ' + danmakuFont(width, height, appearance) + 'px sans-serif';
        layout = commentTimeline(comments, width, height, text => brush.measureText(text).width, appearance);
      }
      if (!frame) return;
      const active = layout.visible(frame);
      if (!active.length && !hasVisibleText) return;
      hasVisibleText = active.length > 0;
      if (gpu) {
        const rect = maskRect;
        gpu.render(active, width, height, scale, danmakuFont(width, height, appearance), layout.lineHeight, frame.maskMode,
          active.length && mask && rect && frame.maskMode !== 'off' ? () => mask?.render(rect, width, height, mediaTime) : undefined);
      } else if (canvas) {
        canvas.setTransform(scale, 0, 0, scale, 0, 0);
        canvas.clearRect(0, 0, width, height);
        for (const { cue, x } of active) paint(canvas, cue, x, cue.y + layout.lineHeight / 2, danmakuFont(width, height, appearance));
      }
    },
    close() { mask?.close(); gpu?.close(); },
  };
}
