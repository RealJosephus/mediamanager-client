export function observeScrollEdges(list: HTMLElement, focusable = false) {
  const edges = () => {
    if (focusable) list.tabIndex = list.scrollHeight > list.clientHeight + 1 ? 0 : -1;
    list.toggleAttribute('data-above', list.scrollTop > 1);
    list.toggleAttribute('data-below', list.scrollHeight - list.clientHeight - list.scrollTop > 1);
  };
  const observer = new ResizeObserver(edges);
  observer.observe(list);
  for (const group of list.children) observer.observe(group);
  list.addEventListener('scroll', edges, { passive: true });
  edges();
  return () => {
    observer.disconnect();
    list.removeEventListener('scroll', edges);
  };
}

// Changing a panel's width or max-height can also resize the observed element.
// Keep initial placement synchronous, then batch resize writes outside the observer delivery.
export function observePanelSize(update: () => void, ...elements: (HTMLElement | null | undefined)[]) {
  let frame: number | undefined;
  const observer = new ResizeObserver(() => {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => { frame = undefined; update(); });
  });
  for (const element of elements) if (element) observer.observe(element);
  return () => {
    observer.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}
