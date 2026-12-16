export interface ViewportBounds {
  x: number; y: number; width: number; height: number;
  /** Physical pixels per CSS pixel at the time the rectangle was measured. */
  scale?: number;
}
export interface Rectangle { left: number; top: number; right: number; bottom: number }
export interface WebPresentation {
  tabId?: string; bounds?: ViewportBounds; occluded: boolean; pauseMedia: boolean;
  /** Menu edges and corner diameter in physical pixels relative to the web surface. */
  menuClip?: [number, number, number, number, number];
}

export function webPresentation(tabId: string | undefined, rect: Rectangle | undefined, viewport: Rectangle,
  scale: number, covered: boolean): WebPresentation {
  if (!tabId) return { occluded: true, pauseMedia: true };
  const hidden = { tabId, occluded: true, pauseMedia: false };
  if (covered || !rect || !Number.isFinite(scale) || scale <= 0) return hidden;
  const left = Math.max(0, rect.left, viewport.left), top = Math.max(0, rect.top, viewport.top);
  const right = Math.min(rect.right, viewport.right), bottom = Math.min(rect.bottom, viewport.bottom);
  if (!(bottom - top >= 48 && right > left)) return hidden;
  // Round the endpoints, not each dimension in isolation. Adjacent controls share an edge.
  const px = (value: number) => Math.round(value * scale);
  const x = px(left), y = px(top), width = px(right) - x, height = px(bottom) - y;
  if (![x, y, width, height].every(n => Number.isSafeInteger(n) && n <= 0x7fff_ffff) || width < 1 || height < 1) return hidden;
  return { tabId, bounds: { x, y, width, height, scale }, occluded: false, pauseMedia: false };
}

/** Keep at most one update in flight and replace, never replay, pending geometry. */
export class HostAirspaceCoordinator {
  #target?: WebPresentation;
  #sent?: string;
  #busy = false;
  #closed = false;
  readonly #apply: (next: WebPresentation) => Promise<void>;
  readonly #fail: (error: unknown) => void;

  constructor(apply: (next: WebPresentation) => Promise<void>, fail: (error: unknown) => void) {
    this.#apply = apply;
    this.#fail = fail;
  }

  update(next: WebPresentation) {
    if (this.#closed) return;
    this.#target = next;
    if (this.#busy || this.#sent === JSON.stringify(next)) return;
    this.#busy = true;
    this.#sent = JSON.stringify(next);
    void this.#apply(next).catch(reason => {
      if (!this.#closed && this.#sent === JSON.stringify(this.#target)) this.#fail(reason);
    }).finally(() => {
      this.#busy = false;
      if (this.#target) this.update(this.#target);
    });
  }

  retry() { this.#sent = undefined; }
  close() { this.#closed = true; this.#target = undefined; }
}
