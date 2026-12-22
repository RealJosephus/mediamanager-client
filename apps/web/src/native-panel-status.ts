// The bridge returns new JSON objects even for an unchanged paused frame.
// Keep polling for device controls, surface changes and document replacement.
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.prototype.hasOwnProperty.call(b, key)
    && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export function panelSnapshot<T extends { time: number }>(previous: T, next: T): T {
  return previous.time === next.time && sameValue(previous, next) ? previous : next;
}
