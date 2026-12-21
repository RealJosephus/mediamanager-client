import { mediaLanguageEndonym, mediaLanguageName } from '@mediamanager/i18n';

type Choice = { label: string; subtitle?: string };
type Track = Choice & { shared?: string; note?: string; title?: string | null; language?: string | null };

function fold(text: string) {
  return text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, digit => String(digit.charCodeAt(0) & 15));
}

export function searchChoices<T extends Choice>(choices: readonly T[], query: string, keywords?: (choice: T) => string) {
  if (!keywords || !query) return { results: choices, searching: false };
  const terms = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return { results: choices, searching: false };
  const results = choices.filter(item => {
    const text = fold([item.label, item.subtitle, keywords(item)].join(' '));
    // A track number starting with 2 should not match recording 12.
    return terms.every(term => /^\d+$/.test(term)
      ? text.match(/\d+/g)?.some(number => number.startsWith(term)) : text.includes(term));
  });
  return { results, searching: true };
}

/** Automatic and Off are commands. Only actual tracks contribute to the
 * search threshold and the shared format description. */
export function trackMenuOptions<T extends Track>(choices: readonly T[], tracks: readonly Track[]) {
  if (tracks.length < 10) return { choices };
  const common = tracks[0]?.shared;
  const panelHint = common && tracks.every(row => row.shared === common) ? common : undefined;
  return {
    panelHint,
    choices: panelHint ? choices.map(row => row.shared ? { ...row, subtitle: row.note } : row) : choices,
    searchKeywords: (row: Track) => [row.language, row.title, row.shared, mediaLanguageName(row.language),
      mediaLanguageName(row.language, 'en'), mediaLanguageEndonym(row.language)].filter(Boolean).join(' '),
  };
}
