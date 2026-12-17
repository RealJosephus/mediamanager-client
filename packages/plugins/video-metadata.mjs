// @ts-check

/** @param {unknown} value */
export function label(value) { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }

/** Keep language variants in external track names such as zh-Hant.Traditional. @param {Record<string, unknown>} stream */
export function trackName(stream) {
  let language = label(stream.Language);
  // Subtitles in the same language may have different translators or editions.
  const subtitle = stream.Type === 'Subtitle';
  const name = label(stream.Title);
  let title = name ?? (subtitle || !language || language === 'und' ? label(stream.DisplayTitle) : undefined);
  if (!title || !subtitle && /^(?:sound|audio|subtitle|text)(?: media)? ?handler$/i.test(title)) return { language };
  // Jellyfin builds DisplayTitle from stream properties when a track has no name.
  // Keep additional information such as Dolby Atmos and leave explicit names alone.
  if (!subtitle && !name) {
    const fields = [label(stream.Codec)?.toLowerCase(), label(stream.ChannelLayout)?.toLowerCase(),
      stream.IsDefault === true ? 'default' : undefined];
    title = title.split(' - ').filter(part => !fields.includes(part.toLowerCase())).join(' - ');
    if (!title) return { language };
  }
  const tag = /^([a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?)(?:\.(.+))?$/i.exec(title);
  if (tag?.[1] && language) {
    try {
      const base = new Intl.Locale(language);
      const named = new Intl.Locale(tag[1]);
      if (base.language === named.language) {
        if (named.script || named.region) language = named.baseName;
        if (!subtitle) {
          title = tag[2];
          if (named.script === 'Hans' && title === 'Simplified' || named.script === 'Hant' && title === 'Traditional') title = undefined;
        }
      }
    } catch { /* A nonstandard server tag is still useful as a title. */ }
  }
  return { language, title };
}

/**
 * Keep the original display order and enrich duplicate names with their provider IDs.
 * @param {unknown} genreItems @param {unknown} studios
 * @param {(id: any) => boolean} validId @param {unknown} [genreNames]
 */
export function videoTerms(genreItems, studios, validId, genreNames) {
  /** @param {unknown} entries */
  function collect(entries) {
    /** @type {Map<string, string | undefined>} */
    const terms = new Map();
    if (Array.isArray(entries)) for (const entry of entries) {
      const name = label(entry?.Name ?? entry?.name ?? entry), id = entry?.Id ?? entry?.id;
      if (name) terms.set(name, validId(id) ? String(id) : terms.get(name));
    }
    return Array.from(terms, ([name, id]) => ({ name, id }));
  }
  const items = collect(genreItems);
  const names = Array.isArray(genreNames) ? genreNames.flatMap(name => label(name) ?? []) : [];
  return { genres: [...new Set([...names, ...items.map(item => item.name)])], genreItems: items, studios: collect(studios) };
}
