// Reproduce a phone host that reports the keyboard separately from the layout viewport.
export async function checkKeyboardAccess(page, field, { width = 320, visible = 280 } = {}) {
  const previous = page.viewportSize();
  const keyboard = height => page.evaluate(value => {
    const root = document.documentElement;
    if (value) root.style.setProperty('--host-keyboard', value + 'px');
    else root.style.removeProperty('--host-keyboard');
    window.dispatchEvent(new Event('host-insets-changed'));
  }, height);
  await page.setViewportSize({ width, height: 568 });
  await field.focus();
  await keyboard(568 - visible);
  await page.waitForFunction(limit => {
    const field = document.activeElement;
    const prompt = field.closest('.input-prompt');
    const label = prompt?.querySelector('h2') ?? field.labels?.[0] ?? (field.getAttribute('aria-label') && field);
    const submit = field.form?.querySelector('button.primary');
    if (!label || !submit) return false;
    if (prompt && (prompt.scrollHeight > prompt.clientHeight + 1 || prompt.scrollWidth > prompt.clientWidth + 1 ||
        prompt.getBoundingClientRect().bottom > limit || field.getBoundingClientRect().height < 44)) return false;
    const top = label.getBoundingClientRect(), bottom = submit.getBoundingClientRect();
    return bottom.bottom <= limit && label.contains(document.elementFromPoint(top.x + 4, top.y + 4)) &&
      submit.contains(document.elementFromPoint(bottom.x + bottom.width / 2, bottom.bottom - 4));
  }, visible);
  await keyboard(0);
  await page.setViewportSize(previous);
}
