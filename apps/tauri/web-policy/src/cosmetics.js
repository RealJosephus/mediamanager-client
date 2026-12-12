(origin, selectors) => {
  if (location.origin !== origin || !document.documentElement) return;
  document.querySelectorAll('style[data-mm-cosmetics]').forEach(node => node.remove());
  if (!selectors.length) return;
  const style = document.createElement('style');
  style.dataset.mmCosmetics = '';
  (document.head || document.documentElement).append(style);
  const sheet = style.sheet;
  if (!sheet) return;
  for (const selector of selectors) {
    try {
      const row = sheet.insertRule(':not(*) { display: none !important }', sheet.cssRules.length);
      sheet.cssRules[row].selectorText = selector;
    } catch { /* An unsupported selector must not suppress the rest of the list. */ }
  }
}
