export interface ParsedDirectStream {
  readonly url: string;
  readonly title: string;
  readonly extension?: string;
  readonly isHls: boolean;
  readonly contentType?: string;
}

const nativeStreamTypes: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  m3u8: 'application/vnd.apple.mpegurl',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg; codecs=opus',
  m4a: 'audio/mp4',
  m4b: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
};

export function parseDirectStreamUrl(
  raw: string,
  canPlayType?: (mimeType: string) => boolean,
): ParsedDirectStream | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const lastSegment = parsed.pathname.split('/').filter(Boolean).at(-1) ?? '';
  let decodedName = lastSegment;
  try {
    decodedName = decodeURIComponent(lastSegment);
  } catch {
    // Keep raw segment if percent-decoding fails.
  }
  const extMatch = /\.([a-z0-9]{2,5})$/i.exec(lastSegment);
  const extension = extMatch?.[1]?.toLowerCase();
  const isHls = extension === 'm3u8';
  const candidateType = extension ? nativeStreamTypes[extension] : undefined;
  let contentType: string | undefined;
  if (candidateType) {
    if (canPlayType) {
      if (canPlayType(candidateType)) contentType = candidateType;
    } else if (typeof document === 'object') {
      const probe = document.createElement('video');
      if (probe.canPlayType(candidateType)) contentType = candidateType;
    }
  }
  return {
    url: parsed.href,
    title: decodedName || parsed.hostname,
    extension,
    isHls,
    contentType,
  };
}
