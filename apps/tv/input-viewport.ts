type Keyboard = { screenY: number; height: number };

/** Edge-to-edge activities sometimes report the display bottom as screenY.
 * A floating TV IME can also be present without reporting insets at all.
 * In that case keep the editor in the upper half while it has focus. */
export function inputOverlap(screen: number, y: number, height: number, editing: boolean, keyboard?: Keyboard | null) {
  if (!keyboard && !editing) return 0;
  const edge = keyboard && keyboard.screenY > 0 && keyboard.screenY < screen ? keyboard.screenY : screen;
  const fromHeight = keyboard && keyboard.height > 0 ? screen - keyboard.height : screen;
  // The IME frame is rounded in native dp while Dimensions divides the
  // physical pixel height in JS. A floating keyboard can report the bottom
  // just inside the display, or only a thin system inset.
  const top = Math.min(edge, fromHeight, keyboard && keyboard.height >= 56 ? screen : screen / 2);
  const visible = top - y - 8;
  return Math.max(0, height - Math.max(56, visible));
}

// Leave space for the label and the preceding action row. With the
// change review open, scrolling directly to the label clips the section
// buttons above the first editor and makes Up miss the row on Android TV.
export function inputScrollTarget(y: number, height: number, viewport: number) {
  return Math.max(0, y - Math.min(88, Math.max(0, viewport - height - 8)));
}

// Keep a row and its gap on either side of an inline scrollable review.
// The inner scroller owns the D-pad until the last card is reached.
export function reviewHeight(screen: number, viewport: number) {
  const limit = screen * 0.34;
  return viewport > 0 ? Math.min(limit, Math.max(64, viewport - 2 * 64)) : limit;
}

export function reviewScrollTarget(top: number, height: number, viewport: number) {
  return Math.max(0, top - Math.max(0, (viewport - height) / 2));
}
