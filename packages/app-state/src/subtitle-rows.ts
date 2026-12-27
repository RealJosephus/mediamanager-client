const bands = 30;
const fullMask = (1 << bands) - 1;

/** Vertical half-open interval in the final display. Bit zero is the top band. */
export function occupiedRows(top: number, bottom: number, height: number): number {
  if (!(height > 0) || !Number.isFinite(height) || !(bottom > top) || top >= height || bottom <= 0) return 0;
  const first = Math.floor(Math.max(0, top) * bands / height);
  const after = Math.ceil(Math.min(height, bottom) * bands / height);
  return (1 << after) - (1 << first);
}

/** Keep each original lane together. A position may split a free interval only
 * when there will still be room for as many lines as before the split. */
export function assignCommentRows(origins: Set<number>, assigned: Map<number, number>, blocked: number,
  height: number, top: number, lineHeight: number, step: number, count: number,
  bottom = top + (count - 1) * step + lineHeight): void {
  if (!origins.size || ![height, top, bottom, step, lineHeight, count].every(Number.isFinite) ||
      height <= 0 || count < 1 || lineHeight <= 0 || step < 0) {
    assigned.clear();
    return;
  }
  const lanes = [...origins].filter(lane => Number.isInteger(lane) && lane >= 0 && lane < count).sort((a, b) => a - b);
  const line = Math.ceil(lineHeight);
  const preferred = (lane: number) => Math.round(top + lane * step);
  const mask = blocked & fullMask;
  const free: { start: number; end: number }[] = [];
  let capacity = 0;
  for (let i = 0; i < bands;) {
    if (mask & 1 << i) { i++; continue; }
    const start = Math.ceil(Math.max(0, top, i * height / bands));
    while (i < bands && !(mask & 1 << i)) i++;
    const end = Math.floor(Math.min(bottom, i * height / bands));
    if (end - start < line) continue;
    free.push({ start, end });
    capacity += Math.floor((end - start) / line);
  }
  const previous = mask && assigned.size ? new Map(assigned) : undefined;
  assigned.clear();
  let needed = Math.min(capacity, lanes.length);
  function reserve(lane: number, target: number, exact: boolean) {
    if (!needed || assigned.has(lane)) return;
    let best = -1, y = 0, distance = Infinity, cost = 0;
    for (let index = 0; index < free.length; index++) {
      const { start, end } = free[index]!;
      let pos = Math.min(Math.max(target, start), end - line);
      // The unoccupied remainder can slide to either end of this gap.
      // Splitting it across two partial lines would cost an extra slot.
      const offset = (pos - start) % line, spare = (end - start) % line;
      let loss = 1;
      if (offset > spare) {
        if (capacity > needed) loss++;
        else pos += offset - spare <= line - offset ? spare - offset : line - offset;
      }
      const delta = Math.abs(pos - target);
      if (delta < distance && (!exact || delta === 0)) {
        best = index; y = pos; distance = delta; cost = loss;
        if (!delta) break;
      }
    }
    if (best < 0) return;
    const { start, end } = free[best]!;
    free.splice(best, 1);
    if (end - y >= 2 * line) free.splice(best, 0, { start: y + line, end });
    if (y - start >= line) free.splice(best, 0, { start, end: y });
    assigned.set(lane, y);
    capacity -= cost;
    needed--;
  }
  // Stabilize already displaced lines first. New arrivals can then use their
  // intended position, followed by the nearest gap for any remaining groups.
  if (previous) for (const lane of lanes) {
    const y = previous.get(lane);
    if (y !== undefined && Number.isInteger(y)) reserve(lane, y, true);
  }
  for (const lane of lanes) reserve(lane, preferred(lane), true);
  for (const lane of lanes) reserve(lane, preferred(lane), false);
}
