// @ts-check

/** @param {unknown} value */
export function label(value) { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }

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
