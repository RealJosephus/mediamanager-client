/** Parse a user-supplied media location at the UI boundary. Only the transport
 * receives the full URL. Display labels never contain its query string. */
export function streamAddress(raw: string, httpsOnly: boolean) {
  const trimmed = raw.trim();
  if (!/^https?:\/\/[^/\\\s?#]/i.test(trimmed) || /[\\#\x00-\x1f\x7f]/.test(trimmed)) return;
  let url: URL;
  try { url = new URL(trimmed); } catch { return; }
  if (httpsOnly && url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.port === '0') return;
  const segment = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
  let title = segment;
  try {
    title = decodeURIComponent(segment).replace(/[\x00-\x1f\x7f]/g, '').trim();
  } catch {
    // A media server can accept a literal percent in an otherwise valid path.
  }
  const extension = /\.([a-z0-9]{2,5})$/i.exec(title)?.[1]?.toLowerCase();
  return { url, title: title || url.hostname, extension };
}
