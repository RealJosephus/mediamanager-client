// Display and search only. Keep escaped separators, percent signs and invisible
// controls intact so a path cannot look like a different URL after decoding.
export function readableBrowserPath(value: string) {
  return value.replace(/%20|(?:%[89a-f][\da-f])+/gi, bytes => {
    if (bytes === '%20') return ' ';
    try {
      const text = decodeURIComponent(bytes);
      return /[\p{C}\p{Z}]/u.test(text) ? bytes : text;
    } catch { return bytes; }
  });
}

export function matchesBrowserRecord(row: { title: string; url?: string; folder?: string }, query: string) {
  if (!query) return true;
  const term = query.toLowerCase();
  return [row.title, row.url, row.folder].join(' ').toLowerCase().includes(term) ||
    !!row.url?.includes('%') && readableBrowserPath(row.url).toLowerCase().includes(term);
}
