const limit = 16 * 1024 * 1024;
const legacy: Record<string, string> = {
  ko: 'euc-kr', kor: 'euc-kr', ja: 'shift_jis', jpn: 'shift_jis',
  zh: 'gb18030', zho: 'gb18030', chi: 'gb18030', ru: 'windows-1251',
  ar: 'windows-1256', el: 'windows-1253', he: 'windows-1255', tr: 'windows-1254', th: 'windows-874',
};

/** Honor explicit encodings before consulting the SAMI language metadata.
 * Korean SAMI commonly uses the Windows superset of EUC-KR without a charset. */
export async function documentText(input: Blob, sami: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!input.size || input.size > limit) throw Error('Unsupported subtitle length');
  const bytes = new Uint8Array(await input.arrayBuffer());
  signal.throwIfAborted();
  const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, 16384));
  const bom = bytes[0] === 255 && bytes[1] === 254 || bytes[0] === 60 && bytes[1] === 0 ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255 || bytes[0] === 0 && bytes[1] === 60 ? 'utf-16be'
    : bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191 ? 'utf-8' : undefined;
  const charset = sami ? /<meta\b[^>]*?\bcharset\s*=\s*['"]?\s*([\w.-]+)/i.exec(head)?.[1]
    : /^\s*<\?xml\s+[^>]*\bencoding\s*=\s*['"]([\w.-]+)['"]/i.exec(head)?.[1];
  try {
    return new TextDecoder(bom ?? charset ?? 'utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    if (!sami || bom || charset) throw error;
    const language = /\blang\s*:\s*["']?([a-z]{2,3}(?:[-_]\w+)*)/i.exec(head)?.[1]?.toLowerCase();
    const encoding = language?.match(/^zh[-_](tw|hant|hk)/) ? 'big5'
      : language && legacy[language.split(/[-_]/)[0]!] || (/\b(?:k[rko]cc|ks_c_5601|euc-kr)\b/i.test(head) ? 'euc-kr' : 'windows-1252');
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  }
}

export function documentCueAt(times: readonly number[], time: number) {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid]! <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export interface DocumentSubtitle {
  times: readonly number[];
  render(index: number, root: HTMLElement, width: number, height: number, continuous: boolean,
    natural: { width: number; height: number }): void;
  animate?(time: number): boolean;
}
