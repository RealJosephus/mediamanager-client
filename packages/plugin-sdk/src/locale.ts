function buildLocaleFallbacks(locale: string): string[] {
  const candidates: string[] = [];
  const push = (tag: string | undefined) => {
    if (tag && !candidates.includes(tag)) candidates.push(tag);
  };
  let canonical = locale.trim().replaceAll('_', '-');
  let parsed: Intl.Locale | undefined;
  try {
    parsed = new Intl.Locale(canonical);
    canonical = parsed.toString();
  } catch {
    // Keep raw normalized tag.
  }
  push(canonical);
  const parts = (parsed?.baseName ?? canonical).split('-').filter(Boolean);
  for (let len = parts.length; len >= (parsed ? 2 : 1); len--) {
    // A script-only tag should follow a more specific regional match.
    if (parsed?.script && len === 2) continue;
    push(parts.slice(0, len).join('-'));
  }
  if (parsed) {
    try {
      const max = parsed.maximize();
      if (parsed.script && parsed.region) {
        const regional = parsed.language + '-' + parsed.region;
        if (new Intl.Locale(regional).maximize().script === parsed.script) push(regional);
      }
      if (max.language === 'zh') {
        if (max.script === 'Hant') {
          if (parsed.region === 'MO' || parsed.region === 'HK') push('zh-HK');
          push('zh-Hant'); push('zh-TW'); push('zh-HK'); push('zh'); push('zh-Hans'); push('zh-CN');
        } else {
          push('zh-Hans'); push('zh-CN'); push('zh'); push('zh-Hant'); push('zh-TW');
        }
      } else if (max.script) {
        push(`${parsed.language}-${max.script}`);
      }
    } catch {
      if (parsed.script) push(parsed.language + '-' + parsed.script);
    }
    push(parsed.language);
    if (parsed.language === 'en' && ['GB', 'AU', 'IE', 'NZ'].includes(parsed.region ?? '')) push('en-GB');
  }
  push('en-US');
  push('en');
  return candidates;
}

type Messages = Readonly<Record<string, string>>;
type Resources = Readonly<Record<string, Messages>>;

/** Match localized text and message catalogs with the same region and script rules. */
export function localeValues<T>(resources: Readonly<Record<string, T>>, locale = 'en-US'): T[] {
  const tables = new Set<T>();
  const byTag = new Map(Object.entries(resources).map(([tag, table]) => [tag.toLowerCase(), table]));
  for (const candidate of buildLocaleFallbacks(locale)) {
    const tag = candidate.toLowerCase();
    const exact = byTag.get(tag);
    if (exact) tables.add(exact);
    if (/^[a-z]{2,3}$/.test(tag) && tag !== 'zh' && tag !== 'en') {
      for (const [region, table] of byTag) if (region.startsWith(tag + '-')) tables.add(table);
    }
  }
  return [...tables];
}

/** Match language variants once per workspace, keeping per-key fallback for partial translations. */
export function localeTables(resources: Resources, locale = 'en-US'): Messages[] {
  return localeValues(resources, locale);
}

export function createMessageLookup(resources: Resources, locale?: string) {
  const tables = localeTables(resources, locale);
  return (key: string, values?: Record<string, string | number>) => {
    const message = tables.find(table => Object.hasOwn(table, key) && table[key])?.[key] ?? key;
    if (!values) return message;
    return message.replace(/\{([a-zA-Z]\w*)\}/g, (field, name: string) =>
      Object.hasOwn(values, name) ? String(values[name]) : field);
  };
}
