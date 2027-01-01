import type { SubtitleLayout } from '@mediamanager/app-state/subtitle-layout';
import { subtitleFrameClock, watchSubtitleDensity, type SubtitleInk } from '@mediamanager/libmedia-custom/subtitle-ink';
import type { CaptionSlot, TimedCaption } from './file-player';
import { layoutWasmBase64 } from '../../../packages/subtitle-layout/layout-wasm.ts';
import { occupiedRows, subtitleRows } from './subtitle-rows';

interface Solver {
  memory: WebAssembly.Memory;
  reset(): void;
  begin(width: number, height: number, left: number, top: number, right: number, bottom: number,
    time: number, mode: number, gap: number): void;
  rects(slot: number): number;
  track(slot: number, count: number, cueId: number, flags: number, margin: number, reserve: number): void;
  solve(): number;
  offset(slot: number, axis: number): number;
}

const modes = { auto: 0, original: 1, split: 2, bar: 3 };
let compiled: WebAssembly.Module | undefined;
function newSolver() {
  compiled ??= new WebAssembly.Module(Uint8Array.from(atob(layoutWasmBase64), c => c.charCodeAt(0)));
  return new WebAssembly.Instance(compiled).exports as unknown as Solver;
}

export interface SceneSource {
  label: string;
  language?: string;
  ink(): SubtitleInk | undefined;
  text?: CaptionSlot['text'];
  delay(): number;
}

function cueFor(event: TimedCaption) {
  if (event.cue || !event.webvtt || typeof VTTCue === 'undefined') return event.cue;
  const cue = new VTTCue(event.start / 1000, event.end / 1000, event.text);
  cue.id = event.identifier ?? '';
  // Validate fields separately so an unknown setting cannot suppress text.
  for (const token of (event.settings ?? '').split(/\s+/)) {
    const [key, raw] = token.split(':');
    if (!raw) continue;
    const [v, align] = raw.split(','), value = v ?? '';
    const n = parseFloat(value), percent = /^\d+(?:\.\d+)?%$/.test(value) && n <= 100;
    if (key === 'line' && (percent || /^-?\d+$/.test(value) && Number.isSafeInteger(n))) {
      cue.snapToLines = !percent;
      cue.line = n;
      if (align === 'start' || align === 'center' || align === 'end') cue.lineAlign = align;
    }
    if (key === 'position' && percent) {
      cue.position = n;
      if (align === 'line-left' || align === 'center' || align === 'line-right') cue.positionAlign = align;
    }
    if (key === 'size' && percent) cue.size = n;
    if (key === 'align' && ['start', 'end', 'center', 'left', 'right'].includes(value)) cue.align = value as VTTCue['align'];
    if (key === 'vertical' && (value === 'rl' || value === 'lr')) cue.vertical = value;
  }
  return cue;
}

function renderLine(doc: Document, event: TimedCaption) {
  const block = doc.createElement('div');
  block.className = 'subtitle-line';
  block.dir = 'auto';
  const cue = cueFor(event);
  // Delegate VTT markup to the browser's restricted cue parser. No HTML
  // from a subtitle file or remote source is inserted into the page.
  if (cue) block.append(cue.getCueAsHTML());
  else block.textContent = event.text;
  if (cue) {
    if (cue.vertical) block.style.writingMode = 'vertical-' + cue.vertical;
    block.style.textAlign = cue.align;
    if (cue.size < 100) block.style.maxInlineSize = cue.size + '%';
    if (cue.line !== 'auto' || cue.position !== 'auto' || cue.vertical) {
      block.classList.add('authored');
      const inline = cue.position === 'auto' ? 50 : cue.position;
      const position = cue.positionAlign === 'auto' ? cue.align : cue.positionAlign;
      const dx = ['line-left', 'left', 'start'].includes(position) ? 0 :
        ['line-right', 'right', 'end'].includes(position) ? -100 : -50;
      block.style.insetInlineStart = inline + '%';
      let dy = 0;
      if (cue.line === 'auto') block.style.insetBlockEnd = '6%';
      else if (cue.snapToLines) {
        if (cue.line < 0) block.style.insetBlockEnd = (-cue.line - 1) * 1.24 + 'em';
        else block.style.insetBlockStart = cue.line * 1.24 + 'em';
      } else {
        block.style.insetBlockStart = cue.line + '%';
        dy = cue.lineAlign === 'end' ? -100 : cue.lineAlign === 'center' ? -50 : 0;
      }
      block.style.translate = cue.vertical ? (cue.vertical === 'rl' ? -dy : dy) + '% ' + dx + '%' : dx + '% ' + dy + '%';
    }
  }
  return block;
}

/** One continuous text layer per track. Only change DOM at a cue boundary.
 * Measure the actual background, ruby and multiline layout after wrapping. */
function measuredText(container: HTMLElement, source: SceneSource, index: number) {
  const doc = container.ownerDocument, node = doc.createElement('div'), lines = doc.createElement('div');
  node.className = 'subtitle-text-plane';
  node.setAttribute('data-plain-captions', '');
  node.setAttribute('role', 'group');
  node.setAttribute('aria-label', source.label);
  node.setAttribute('data-subtitle-slot', String(index));
  if (source.language) node.lang = source.language;
  lines.className = 'subtitle-lines';
  node.append(lines);
  container.append(node);
  let previous: readonly TimedCaption[] = [], active: TimedCaption[] = [];
  let boundary = -Infinity, previousTime = Infinity, ink: SubtitleInk | undefined;
  let preview: HTMLElement | undefined;
  function paint(now: number, remeasure: boolean) {
    const time = now - source.delay(), entries = source.text!.read(now, 3000);
    if (!remeasure && time >= previousTime && time < boundary && previous === entries) {
      previousTime = time;
      return ink;
    }
    previousTime = time;
    previous = entries;
    boundary = Infinity;
    const visible: TimedCaption[] = [], ahead: TimedCaption[] = [];
    for (const entry of entries) {
      if (entry.end <= time) continue;
      if (entry.start > time) {
        boundary = Math.min(boundary, entry.start);
        if (ahead.length < 12 && entry.start <= time + 3000) ahead.push(entry);
      } else {
        visible.push(entry);
        boundary = Math.min(boundary, entry.end);
      }
    }
    let ended: number | undefined;
    if (!visible.length) {
      // A seek into a short break must recover the earlier reservation
      // without painting a single pixel of the already ended caption.
      let recent = -Infinity;
      for (const entry of entries) if (entry.end <= time && entry.end > time - 350) recent = Math.max(recent, entry.end);
      if (Number.isFinite(recent)) {
        ended = recent + source.delay();
        boundary = Math.min(boundary, recent + 350);
        for (const cue of entries) if (cue.start < recent && cue.end >= recent) visible.push(cue);
      }
    }
    lines.style.visibility = ended === undefined ? '' : 'hidden';
    lines.setAttribute('aria-hidden', String(ended !== undefined));
    if (visible.length !== active.length || visible.some((cue, i) => cue !== active[i])) {
      active = visible;
      lines.replaceChildren(...active.map(cue => renderLine(doc, cue)));
    }
    if (!active.length) return ink = undefined;
    if (ahead.length) {
      preview ??= doc.createElement('div');
      preview.className = 'subtitle-lines preview';
      preview.setAttribute('aria-hidden', 'true');
      preview.replaceChildren(...ahead.map(cue => renderLine(doc, cue)));
      node.append(preview);
    }
    const box = node.getBoundingClientRect(), rects: number[] = [];
    let flags = 8, reserveHeight = 0;
    for (const line of lines.children) {
      const area = line.getBoundingClientRect();
      if (!area.width || !area.height) continue;
      if (line.classList.contains('authored')) flags = 1;
      rects.push(Math.floor(area.left - box.left), Math.floor(area.top - box.top),
        Math.ceil(area.right - box.left), Math.ceil(area.bottom - box.top));
    }
    if (active.some(cue => cue.cue?.vertical || /\bvertical:(?:rl|lr)/.test(cue.settings ?? ''))) flags |= 4;
    if (preview && ahead.length) {
      const heights = Array.from(preview.children, el => el.getBoundingClientRect().height);
      for (const event of ahead) {
        const height = ahead.reduce((sum, cue, i) => sum + (cue.start <= event.start && cue.end > event.start ? heights[i]! : 0), 0);
        reserveHeight = Math.max(reserveHeight, height);
      }
      preview.remove();
    }
    return ink = { element: node, width: box.width, height: box.height, rects: Int32Array.from(rects),
      cueId: Math.round(active[0]!.start) + 1, flags, reserveHeight,
      started: active.reduce((latest, event) => Math.max(latest, event.start), -Infinity) + source.delay(), ended };
  }
  return { paint, destroy: () => node.remove() };
}

type Plane = { source: SceneSource; text?: ReturnType<typeof measuredText>; ink?: SubtitleInk; x: number; y: number };
function restore(plane: Plane) {
  if (plane.ink) {
    const el = plane.ink.element;
    el.style.removeProperty('translate');
    el.removeAttribute('data-subtitle-slot');
    el.removeAttribute('aria-label');
    el.removeAttribute('lang');
    if (el.localName === 'canvas') el.removeAttribute('role');
    if (el.parentElement?.classList.contains('bitmap-subtitles')) el.parentElement.setAttribute('aria-hidden', 'true');
  }
  plane.x = plane.y = 0;
}

/** The engine owns clocks, packets and actual glyph pixels. The scene
 * transforms both coverage maps once in final display coordinates, solves
 * them together, then commits the two translations in the same paint. */
export function createSubtitleScene(container: HTMLElement, clock: () => number) {
  let solver: Solver | undefined, layout: SubtitleLayout;
  const raf = subtitleFrameClock(container);
  let planes: Plane[] = [], scheduled = false, dirty = true, conflict = false;
  let stage: Element | null = null;
  const safe = container.ownerDocument.createElement('div');
  safe.className = 'subtitle-safe-area';
  safe.setAttribute('aria-hidden', 'true');
  let observer: ResizeObserver | undefined;
  let stopDensityWatch: (() => void) | undefined;
  let opening = true;
  function invalidate() {
    if (!planes.length || scheduled) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; draw(true); });
  }
  function draw(force: boolean) {
    if (!solver || !planes.length) return;
    const now = Math.round(clock() * 1000);
    if (!Number.isFinite(now)) return;
    const inks = planes.map(p => p.text ? p.text.paint(now, dirty) : p.source.ink());
    if (!dirty && !force && planes.every((p, i) => p.ink === inks[i] || inks[i]?.ended !== undefined && !p.ink)) return;
    if (opening && inks.every(ink => ink?.rects.length)) {
      // The workers may arrive in different tasks after seeking. The first
      // complete pair must be eligible to reconstruct the preceding overlap.
      if (inks.some(ink => ink?.ended !== undefined)) solver.reset();
      opening = false;
    }
    dirty = false;
    const box = container.getBoundingClientRect(), area = safe.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const ratio = Math.min(container.ownerDocument.defaultView?.devicePixelRatio || 1, 16384 / Math.max(box.width, box.height));
    const width = Math.round(box.width * ratio), height = Math.round(box.height * ratio);
    const left = Math.round((area.left - box.left) * ratio), top = Math.round((area.top - box.top) * ratio);
    const right = Math.round((area.right - box.left) * ratio), bottom = Math.round((area.bottom - box.top) * ratio);
    solver.begin(width, height, Math.max(0, left), Math.max(0, top), Math.min(width, right), Math.min(height, bottom),
      now, modes[layout.mode], 0);
    // clientWidth and clientHeight are rounded to whole CSS pixels. An
    // aspect-ratio surface often has a fractional height, which must not be
    // mistaken for a transform and used to resample both subtitle layers.
    const style = container.ownerDocument.defaultView?.getComputedStyle(container);
    const inverse = (size: string | undefined, extent: number) => {
      const local = parseFloat(size ?? '');
      return local > 0 && Math.abs(extent - local) > 1 / 64 ? local / extent : 1;
    };
    const cssX = inverse(style?.width, box.width), cssY = inverse(style?.height, box.height);
    const masks: (Int32Array | undefined)[] = [];
    for (const [i, plane] of planes.entries()) {
      const other = inks[1 - i], lock = layout.lock === (i ? 'secondary' : 'primary') ? 2 : 0;
      let ink = inks[i];
      if (ink?.ended !== undefined && (other?.started === undefined || other.ended !== undefined ||
        other.started >= ink.ended || ink.ended > now || now - ink.ended >= 350 || ink.flags !== 8 || other.flags !== 8)) ink = undefined;
      const margin = i ? layout.secondaryMargin : layout.primaryMargin;
      if (ink?.element !== plane.ink?.element) {
        if (plane.ink) observer?.unobserve(plane.ink.element);
        restore(plane);
        if (ink) {
          observer?.observe(ink.element);
          ink.element.setAttribute('data-subtitle-slot', String(i));
          ink.element.setAttribute('aria-label', plane.source.label);
          if (ink.element.localName === 'canvas') ink.element.setAttribute('role', 'img');
          if (ink.element.parentElement?.classList.contains('bitmap-subtitles')) ink.element.parentElement.removeAttribute('aria-hidden');
          if (plane.source.language) ink.element.lang = plane.source.language;
        }
      }
      plane.ink = ink;
      if (!ink?.width || !ink.height || !ink.rects.length) {
        solver.track(i, 0, 0, lock, margin, 0);
        continue;
      }
      const region = ink.element.getBoundingClientRect();
      const sx = ratio * region.width / ink.width, sy = ratio * region.height / ink.height;
      // An overlay can temporarily suppress translation while a worker
      // publishes new ink. Undo only the offset present in the measured
      // rectangle, or a paused cue moves twice on the next paint.
      const translated = (plane.x || plane.y) && ink.element.ownerDocument.defaultView?.getComputedStyle(ink.element).translate !== 'none';
      const dx = ratio * (region.left - box.left - (translated ? plane.x / cssX : 0));
      const dy = ratio * (region.top - box.top - (translated ? plane.y / cssY : 0));
      const src = ink.rects, dst = new Int32Array(solver.memory.buffer, solver.rects(i), 65536 * 4);
      if (src.length > dst.length || src.length % 4) {
        // Never solve a truncated mask. An out-of-range count makes the
        // shared core retain both planes and report an unresolved collision.
        solver.track(i, dst.length / 4 + 1, ink.cueId, ink.flags | lock, margin, 0);
        continue;
      }
      let count = 0;
      for (let j = 0; j < src.length; j += 4) {
        dst[count++] = Math.floor(dx + src[j]! * sx + 0.0001);
        dst[count++] = Math.floor(dy + src[j + 1]! * sy + 0.0001);
        dst[count++] = Math.ceil(dx + src[j + 2]! * sx - 0.0001);
        dst[count++] = Math.ceil(dy + src[j + 3]! * sy - 0.0001);
      }
      if (ink.ended === undefined) masks[i] = dst.subarray(0, count);
      solver.track(i, count / 4, ink.cueId, ink.flags | lock | (ink.ended === undefined ? 0 : 16), margin, Math.ceil((ink.reserveHeight ?? 0) * sy));
    }
    conflict = solver.solve() !== 0;
    container.toggleAttribute('data-subtitle-collision', conflict);
    const currentStage = container.closest('.stage');
    if (stage && stage !== currentStage) subtitleRows.delete(stage);
    stage = currentStage;
    let rows = 0;
    for (const [i, plane] of planes.entries()) {
      if (!plane.ink) continue;
      const x = solver.offset(i, 0), y = solver.offset(i, 1);
      const mask = masks[i];
      if (stage && mask) {
        for (let j = 0; j < mask.length; j += 4) {
          if (mask[j]! + x < width && mask[j + 2]! + x > 0) rows |= occupiedRows(mask[j + 1]! + y, mask[j + 3]! + y, height);
        }
      }
      plane.x = x / ratio * cssX;
      plane.y = y / ratio * cssY;
      plane.ink.element.style.translate = plane.x + 'px ' + plane.y + 'px';
    }
    if (stage) subtitleRows.set(stage, rows);
  }
  function tick() {
    draw(false);
    if (planes.some(p => p.text)) raf.request(tick);
  }
  function reset() { solver?.reset(); opening = true; dirty = true; invalidate(); }
  function clear() {
    raf.cancel();
    if (stage) subtitleRows.delete(stage);
    stage = null;
    observer?.disconnect();
    stopDensityWatch?.();
    stopDensityWatch = undefined;
    for (const plane of planes) { restore(plane); plane.text?.destroy(); }
    planes = [];
    conflict = false;
    safe.remove();
    container.removeAttribute('data-subtitle-collision');
    container.removeAttribute('data-dual-subtitles');
    container.removeAttribute('data-subtitle-band');
  }
  function configure(pair: [SceneSource, SceneSource] | undefined, value: SubtitleLayout) {
    clear();
    if (!pair) return;
    solver ??= newSolver();
    solver.reset();
    opening = true;
    layout = value;
    dirty = true;
    container.setAttribute('data-dual-subtitles', '');
    container.toggleAttribute('data-subtitle-band', layout.mode === 'bar');
    container.append(safe);
    observer ??= new ResizeObserver(() => { dirty = true; invalidate(); });
    observer.observe(safe);
    observer.observe(container);
    stopDensityWatch = watchSubtitleDensity(container, reset);
    planes = pair.map((source, i) => ({
      source, text: source.text && measuredText(container, source, i), x: 0, y: 0,
    }));
    tick();
  }
  return { configure, reset, invalidate, collision: () => conflict, destroy() { clear(); raf.destroy(); } };
}
