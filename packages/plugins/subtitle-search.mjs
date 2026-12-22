// @ts-check

import { action } from './media-browser-controls.mjs';
import { records } from './metadata-values.mjs';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {{language: string, perfect: boolean, start: number}} Search */
/** @typedef {{id: string, label: string, details: string, identity: string}} Candidate */

const pageSize = 12;

/** @param {Translate} tr @param {Request} request @param {string} item @param {string} title
 * @param {readonly import('../plugin-sdk/src/index.ts').UiSchemaOption[]} choices
 * @param {string | undefined} sourceId @param {Search} [search] */
export async function subtitleSearch(tr, request, item, title, choices, sourceId, search) {
  const base = item + '/RemoteSearch/Subtitles/';
  /** @param {Search} query */
  async function find(query) {
    const params = new URLSearchParams({ IsPerfectMatch: String(query.perfect) });
    if (sourceId) params.set('MediaSourceId', sourceId);
    const response = await request(base + encodeURIComponent(query.language) + '?' + params, { timeoutMs: 120000 });
    const data = await response.json();
    const seen = new Set();
    const results = Array.isArray(data) ? data : data?.Items;
    if (!Array.isArray(results)) throw new Error('response');
    return records(results).map(row => {
      const id = row.Id;
      if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..' || /[\\/\x00-\x1f]/.test(id) || seen.has(id)) {
        throw new Error('response');
      }
      seen.add(id);
      const label = [row.ProviderName, row.Name, row.Format, row.ThreeLetterISOLanguageName ?? row.Language]
        .filter(value => typeof value === 'string' && value).join(' · ');
      const details = [row.Author, row.Comment, tr.timestamp(row.DateCreated),
        row.IsHashMatch && tr('Exact match'), (row.Forced || row.IsForced) && tr('Forced subtitles'),
        (row.HearingImpaired || row.IsHearingImpaired) && tr('Hearing impaired'),
        row.AiTranslated && tr('AI translation'), row.MachineTranslated && tr('Machine translation'),
        Number.isFinite(row.FrameRate) && tr.number(row.FrameRate) + ' fps',
        Number.isFinite(row.CommunityRating) && '★ ' + tr.number(row.CommunityRating),
        Number.isSafeInteger(row.DownloadCount) && tr('{count} downloads', { count: tr.number(row.DownloadCount) })]
        .filter(value => typeof value === 'string' && value).join(' · ');
      const identity = JSON.stringify([id, label, row.Author, row.Comment, row.DateCreated, row.IsHashMatch, row.Forced, row.IsForced,
        row.HearingImpaired, row.IsHearingImpaired, row.FrameRate, row.AiTranslated, row.MachineTranslated]);
      return { id, label, details, identity };
    });
  }

  const language = search?.language ?? choices.find(entry => entry.value === 'eng')?.value ?? choices[0]?.value;
  if (!language || !choices.some(option => option.value === language)) throw new Error('configuration-changed');
  const values = { queryLanguage: language, exactMatch: search?.perfect ?? false };
  /** @type {Field[]} */
  const fields = [
    { id: 'queryLanguage', kind: 'select', label: tr('Subtitle language'), options: choices, required: true },
    { id: 'exactMatch', kind: 'switch', label: tr('Exact match') },
    action('searchSubtitles', tr('Search subtitles'), tr('Search subtitle providers for {title}?', { title })),
  ];
  /** @type {Map<string, Candidate>} */
  const downloads = new Map();
  /** @type {Map<string, number>} */
  const pages = new Map();
  if (search) {
    const rows = await find(search);
    const start = Math.min(search.start, Math.max(0, Math.floor((rows.length - 1) / pageSize) * pageSize));
    if (!rows.length) fields.push({ id: 'emptyResults', label: tr('Subtitles'), description: tr('No subtitles found.'), kind: 'status-card' });
    if (start > 0) {
      pages.set('previousSubtitles', start - pageSize);
      fields.push(action('previousSubtitles', tr('Previous subtitles'), tr('Show previous subtitles?')));
    }
    for (const [i, candidate] of rows.slice(start, start + pageSize).entries()) {
      const id = 'downloadSubtitle' + (i + start);
      const name = [tr.number(start + i + 1), candidate.label].filter(Boolean).join(' · ');
      fields.push({ id: 'match' + (i + start), label: name, description: candidate.details, kind: 'status-card' },
        action(id, tr('Download subtitle {index}', { index: tr.number(start + i + 1) }),
          tr('Download {track} for {title}?', { track: name, title })));
      downloads.set(id, candidate);
    }
    if (rows.length > start + pageSize) {
      pages.set('nextSubtitles', start + pageSize);
      fields.push(action('nextSubtitles', tr('Next subtitles'), tr('Show next subtitles?')));
    }
  }

  /** @param {string} id @param {Readonly<Record<string, unknown>>} draft */
  function command(id, draft) {
    const { queryLanguage, exactMatch } = draft;
    if (Object.keys(draft).length !== 2 || typeof exactMatch !== 'boolean' || typeof queryLanguage !== 'string'
      || !choices.some(option => option.value === queryLanguage)) throw new Error('invalid-setting');
    if (id === 'searchSubtitles') return { search: { language: queryLanguage, perfect: exactMatch, start: 0 } };
    if (!search || queryLanguage !== search.language || exactMatch !== search.perfect) throw new Error('invalid-setting');
    const start = pages.get(id);
    if (start !== undefined) return { search: { ...search, start } };
    const candidate = downloads.get(id);
    if (!candidate) throw new Error('forbidden');
    return { candidate };
  }

  /** @param {Candidate} selected */
  async function verify(selected) {
    if (!search || !(await find(search)).some(row => row.identity === selected.identity)) throw new Error('configuration-changed');
    return base + encodeURIComponent(selected.id) + (sourceId ? '?MediaSourceId=' + encodeURIComponent(sourceId) : '');
  }

  return { section: { id: 'subtitleSearch', title: tr('Search subtitles'), fields }, values, command, verify };
}
