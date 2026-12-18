import assert from 'node:assert/strict';

// Reproduce a phone host that reports the keyboard separately from the layout viewport.
export function keyboardInset(page, height) {
  return page.evaluate(value => {
    const root = document.documentElement;
    if (value) root.style.setProperty('--host-keyboard', value + 'px');
    else root.style.removeProperty('--host-keyboard');
    window.dispatchEvent(new Event('host-insets-changed'));
  }, height);
}

export async function checkConfirmationActions(page, dialog) {
  const previous = page.viewportSize();
  await dialog.waitFor();
  const check = () => dialog.evaluate(panel => {
    const buttons = [...panel.querySelectorAll('.dialog-actions > button')];
    return buttons.length === 3 && buttons.every(button => {
      const box = button.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= 168 &&
        box.width >= 44 && box.height >= 44 && button.clientHeight === buttons[0].clientHeight &&
        button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
  });
  await page.setViewportSize({ width: 274, height: 168 });
  assert.ok(await check(), 'All actions fit on the first frame after rotation');
  await page.setViewportSize({ width: 568, height: 320 });
  await keyboardInset(page, 152);
  assert.ok(await check(), 'All actions fit above the keyboard');
  await keyboardInset(page, 0);
  await page.setViewportSize(previous);
}

export async function checkKeyboardAccess(page, field, { width = 320, visible = 280 } = {}) {
  const previous = page.viewportSize();
  await page.setViewportSize({ width, height: 568 });
  await field.focus();
  await keyboardInset(page, 568 - visible);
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
  await keyboardInset(page, 0);
  await page.setViewportSize(previous);
}
