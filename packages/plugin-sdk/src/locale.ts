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
  const parts = canonical.split('-').filter(Boolean);
  for (let len = parts.length - 1; len >= 1; len--) {
    push(parts.slice(0, len).join('-'));
  }
  if (parsed) {
    try {
      const max = parsed.maximize();
      if (max.language === 'zh') {
        if (max.script === 'Hant') {
          if (parsed.region === 'MO' || parsed.region === 'HK') push('zh-HK');
          push('zh-Hant'); push('zh-TW'); push('zh-HK'); push('zh-Hans'); push('zh-CN');
        } else {
          push('zh-Hans'); push('zh-CN'); push('zh-Hant'); push('zh-TW');
        }
      } else if (parsed.script) {
        push(`${parsed.language}-${parsed.script}`);
      }
      push(parsed.language);
    } catch {
      // Ignore maximize failures on exotic subtags.
    }
  }
  push('en-US');
  push('en');
  return candidates;
}

type Messages = Readonly<Record<string, string>>;
type Resources = Readonly<Record<string, Messages>>;

/** Match language variants once per workspace, keeping per-key fallback for partial translations. */
export function localeTables(resources: Resources, locale = 'en-US'): Messages[] {
  const tables = new Set<Messages>();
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

export function createMessageLookup(resources: Resources, locale?: string) {
  const tables = localeTables(resources, locale);
  return (key: string, values?: Record<string, string | number>) => {
    const message = tables.find(table => Object.hasOwn(table, key) && table[key])?.[key] ?? key;
    if (!values) return message;
    return message.replace(/\{([a-zA-Z]\w*)\}/g, (field, name: string) =>
      Object.hasOwn(values, name) ? String(values[name]) : field);
  };
}
