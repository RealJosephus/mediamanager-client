type Keyboard = { screenY: number; height: number };

/** Edge-to-edge activities sometimes report the display bottom as screenY.
 * A floating TV IME can also be present without reporting insets at all.
 * In that case keep the editor in the upper half while it has focus. */
export function inputOverlap(screen: number, y: number, height: number, editing: boolean, keyboard?: Keyboard | null) {
  if (!keyboard && !editing) return 0;
  const edge = keyboard && keyboard.screenY > 0 && keyboard.screenY < screen ? keyboard.screenY : screen;
  const fromHeight = keyboard && keyboard.height > 0 ? screen - keyboard.height : screen;
  const top = Math.min(edge, fromHeight);
  const visible = (top < screen ? top : screen / 2) - y - 8;
  return Math.max(0, height - Math.max(56, visible));
}

// Keep the entire field visible and retain its label where space permits.
export function inputScrollTarget(y: number, height: number, viewport: number) {
  return Math.max(0, y - Math.min(48, Math.max(0, viewport - height - 8)));
}
