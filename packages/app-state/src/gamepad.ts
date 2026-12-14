export type Direction = 'left' | 'right' | 'up' | 'down';
export type PadAction = Direction | 'accept' | 'back' | 'menu';
interface Controller {
  buttons: readonly { pressed: boolean }[];
  axes: readonly number[];
}

function read(input: Controller, previous?: PadAction): PadAction | undefined {
  const pressed = (i: number) => input.buttons[i]?.pressed;
  if (pressed(1)) return 'back';
  if (pressed(0)) return 'accept';
  if (pressed(2)) return 'menu';
  if (pressed(12)) return 'up';
  if (pressed(13)) return 'down';
  if (pressed(14)) return 'left';
  if (pressed(15)) return 'right';
  const x = input.axes[0] ?? 0, y = input.axes[1] ?? 0;
  const direction = Math.abs(x) > Math.abs(y) ? x < 0 ? 'left' : 'right' : y < 0 ? 'up' : 'down';
  if (Math.max(Math.abs(x), Math.abs(y)) >= (previous === direction ? 0.35 : 0.6)) return direction;
}

/** One action per press. After a focus change wait for a neutral controller. */
export function gamepadReader(waitForRelease = false) {
  let held: PadAction | undefined, repeatAt = 0;
  return (input: Controller, now: number): PadAction | undefined => {
    const next = read(input, held);
    if (!next) { held = undefined; waitForRelease = false; return; }
    if (waitForRelease) return;
    if (next !== held) {
      held = next;
      repeatAt = now + 350;
      return next;
    }
    if (now < repeatAt || held === 'accept' || held === 'back' || held === 'menu') return;
    repeatAt = now + 90;
    return held;
  };
}

interface Bounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Items arrive in reading order. Explicit rows take precedence over geometric shortcuts. */
export function directionalTarget<T extends Bounds>(current: T, items: readonly T[], direction: Direction,
  sameGrid?: (candidate: T) => boolean): T | undefined {
  const horizontal = direction === 'left' || direction === 'right';
  const sign = direction === 'left' || direction === 'up' ? -1 : 1;
  let best: T | undefined, bestDistance = Infinity, bestOffset = Infinity;
  let neighbor: T | undefined, rowDistance = Infinity, columnDistance = Infinity;
  for (const item of items) {
    if (item === current) continue;
    const dx = item.left - current.left + (item.width - current.width) / 2;
    const dy = item.top - current.top + (item.height - current.height) / 2;
    const primary = sign * (horizontal ? dx : dy);
    if (primary <= 0.5) continue;
    const offset = Math.abs(horizontal ? dy : dx);
    if (sameGrid?.(item)) {
      // Top edges stay aligned even when different titles wrap onto a second line.
      const row = Math.abs(item.top - current.top);
      if (horizontal ? row <= 1 : row > 1) {
        const along = horizontal ? primary : row;
        if (along < rowDistance - 0.5 || Math.abs(along - rowDistance) <= 0.5 && offset < columnDistance) {
          neighbor = item;
          rowDistance = along;
          columnDistance = offset;
        }
      }
      continue;
    }
    const distance = primary + 3 * offset;
    if (distance < bestDistance || distance === bestDistance && offset < bestOffset) {
      best = item;
      bestDistance = distance;
      bestOffset = offset;
    }
  }
  return neighbor ?? best;
}
