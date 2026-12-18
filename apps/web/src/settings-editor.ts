// Reveal the actions or matching results as well as the field when the keyboard opens.
export function revealSettingsEditor(editor: HTMLElement | null) {
  if (!editor) return;
  const page = editor.closest('.browser-setting-page, [data-scroll]');
  const reveal = () => {
    if (!editor.matches(':focus-within')) return;
    const short = page && page.clientHeight < editor.offsetHeight;
    const target = short ? editor.querySelector('input')?.parentElement ?? editor : editor;
    target.scrollIntoView({ block: short ? 'start' : 'nearest' });
  };
  const resize = new ResizeObserver(reveal);
  resize.observe(editor);
  if (page) resize.observe(page);
  editor.addEventListener('focusin', reveal);
  return () => {
    editor.removeEventListener('focusin', reveal);
    resize.disconnect();
  };
}
