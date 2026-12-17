// Reproduce a phone host that reports the keyboard separately from the layout viewport.
export async function checkKeyboardAccess(page, field) {
  const previous = page.viewportSize();
  const keyboard = height => page.evaluate(value => {
    const root = document.documentElement;
    if (value) root.style.setProperty('--host-keyboard', value + 'px');
    else root.style.removeProperty('--host-keyboard');
    window.dispatchEvent(new Event('host-insets-changed'));
  }, height);
  await page.setViewportSize({ width: 320, height: 568 });
  await field.focus();
  await keyboard(288);
  await page.waitForFunction(() => {
    const field = document.activeElement;
    const label = field.closest('label'), submit = field.form?.querySelector('button.primary');
    if (!label || !submit) return false;
    const top = label.getBoundingClientRect(), bottom = submit.getBoundingClientRect();
    return bottom.bottom <= 280 && label.contains(document.elementFromPoint(top.x + 4, top.y + 4)) &&
      submit.contains(document.elementFromPoint(bottom.x + bottom.width / 2, bottom.bottom - 4));
  });
  await keyboard(0);
  await page.setViewportSize(previous);
}
