// @ts-check

import { action } from './media-browser-controls.mjs';
import { records } from './metadata-values.mjs';
import { previewRows, subtitlePreview } from './subtitle-preview.mjs';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {'any' | 'yes' | 'no' | 'unknown'} Filter */
/** @typedef {{candidate: Candidate, index: number, page: number, data: Awaited<ReturnType<typeof subtitlePreview>>}} Preview */
/** @typedef {{language: string, perfect: boolean, forced: Filter, impaired: Filter, start: number, preview?: Preview}} Search */
/** @typedef {{id: string, label: string, details: string, identity: string, text: boolean}} Candidate */

const pageSize = 12;

/** @param {unknown} value @returns {value is Filter} */
function isFilter(value) {
  return value === 'any' || value === 'yes' || value === 'no' || value === 'unknown';
}

/** Missing provider metadata is distinct from an explicit negative.
 * @param {Filter} filter @param {unknown} value */
function matches(filter, value) {
  return filter === 'any' || filter === (value === true ? 'yes' : value === false ? 'no' : 'unknown');
}

/** @param {Translate} tr @param {Request} request @param {string} item @param {string} title
 * @param {readonly import('../plugin-sdk/src/index.ts').UiSchemaOption[]} choices
 * @param {string | undefined} sourceId @param {Search} [search] */
export async function subtitleSearch(tr, request, item, title, choices, sourceId, search) {
  const base = item + '/RemoteSearch/Subtitles/';
  /** @param {Search} query */
  async function find(query) {
    const params = new URLSearchParams({ IsPerfectMatch: String(query.perfect) });
    if (sourceId) {
      params.set('MediaSourceId', sourceId);
      for (const [field, filter] of Object.entries({ IsForced: query.forced, IsHearingImpaired: query.impaired })) {
        if (filter === 'yes' || filter === 'no') params.set(field, String(filter === 'yes'));
      }
    }
    const response = await request(base + encodeURIComponent(query.language) + '?' + params, { timeoutMs: 120000 });
    const data = await response.json();
    const seen = new Set();
    const results = Array.isArray(data) ? data : data?.Items;
    if (!Array.isArray(results)) throw new Error('response');
    return records(results).flatMap(row => {
      const id = row.Id;
      if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..' || /[\\/\x00-\x1f]/.test(id) || seen.has(id)) {
        throw new Error('response');
      }
      seen.add(id);
      // Some providers ignore server-side filters. Apply the same selection
      // before pagination and when rechecking the chosen download.
      const forced = row.Forced ?? row.IsForced, impaired = row.HearingImpaired ?? row.IsHearingImpaired;
      if (!matches(query.forced, forced) || !matches(query.impaired, impaired)) return [];
      const label = [row.ProviderName, row.Name, row.Format, row.ThreeLetterISOLanguageName ?? row.Language]
        .filter(value => typeof value === 'string' && value).join(' · ');
      const details = [row.Author, row.Comment, tr.timestamp(row.DateCreated),
        row.IsHashMatch && tr('Exact match'), forced === true && tr('Forced subtitles'),
        impaired === true && tr('Hearing impaired'),
        row.AiTranslated && tr('AI translation'), row.MachineTranslated && tr('Machine translation'),
        Number.isFinite(row.FrameRate) && tr.number(row.FrameRate) + ' fps',
        Number.isFinite(row.CommunityRating) && '★ ' + tr.number(row.CommunityRating),
        Number.isSafeInteger(row.DownloadCount) && tr('{count} downloads', { count: tr.number(row.DownloadCount) })]
        .filter(value => typeof value === 'string' && value).join(' · ');
      const identity = JSON.stringify([id, label, row.Author, row.Comment, row.DateCreated, row.IsHashMatch, row.Forced, row.IsForced,
        row.HearingImpaired, row.IsHearingImpaired, row.FrameRate, row.AiTranslated, row.MachineTranslated]);
      const text = /^(?:srt|subrip|vtt|webvtt|ssa|ass|sami|smi|ttml|dfxp)$/i.test(row.Format);
      return [{ id, label, details, identity, text }];
    });
  }

  const language = search?.language ?? choices.find(entry => entry.value === 'eng')?.value ?? choices[0]?.value;
  if (!language || !choices.some(option => option.value === language)) throw new Error('configuration-changed');
  const values = { queryLanguage: language, exactMatch: search?.perfect ?? false,
    queryForced: search?.forced ?? 'any', queryImpaired: search?.impaired ?? 'any' };
  const options = [{ value: 'any', label: tr('Any status') }, { value: 'yes', label: tr('Yes') },
    { value: 'no', label: tr('No') }, { value: 'unknown', label: tr('Not reported') }];
  /** @type {Field[]} */
  const fields = [
    { id: 'queryLanguage', kind: 'select', label: tr('Subtitle language'), options: choices, required: true },
    { id: 'exactMatch', kind: 'switch', label: tr('Exact match') },
    { id: 'queryForced', kind: 'select', label: tr('Forced subtitles'), options, required: true },
    { id: 'queryImpaired', kind: 'select', label: tr('Hearing impaired'), options, required: true },
    action('searchSubtitles', tr('Search subtitles'), tr('Search subtitle providers for {title}?', { title })),
  ];
  /** @type {Map<string, Candidate>} */
  const downloads = new Map();
  /** @type {Map<string, {candidate: Candidate, index: number}>} */
  const previews = new Map();
  /** @type {Map<string, number>} */
  const pages = new Map();
  /** @param {Candidate} candidate @param {number} index */
  function offer(candidate, index) {
    const number = tr.number(index + 1), name = [number, candidate.label].filter(Boolean).join(' · ');
    fields.push({ id: 'match' + index, label: name, description: candidate.details, kind: 'status-card' });
    if (candidate.text && !search?.preview) {
      const label = tr('Preview subtitle {index}', { index: number });
      fields.push(action('previewSubtitle' + index, label, label));
      previews.set('previewSubtitle' + index, { candidate, index });
    }
    const id = 'downloadSubtitle' + index;
    fields.push(action(id, tr('Download subtitle {index}', { index: number }),
      tr('Download {track} for {title}?', { track: name, title })));
    downloads.set(id, candidate);
  }
  if (search?.preview) {
    const { candidate, index, page, data } = search.preview;
    offer(candidate, index);
    fields.push(action('subtitleResults', tr('Back to results'), tr('Back to results')));
    if (page) fields.push(action('previousPreview', tr('Previous page'), tr('Previous page')));
    for (const row of previewRows(data, page)) fields.push({ id: 'line' + row.index, kind: 'status-card',
      label: tr.number(row.index + 1), description: row.line });
    if (page + 1 < data.offsets.length) fields.push(action('nextPreview', tr('Next page'), tr('Next page')));
  } else if (search) {
    const rows = await find(search);
    const start = Math.min(search.start, Math.max(0, Math.floor((rows.length - 1) / pageSize) * pageSize));
    if (!rows.length) fields.push({ id: 'emptyResults', label: tr('Subtitles'), description: tr('No subtitles found.'), kind: 'status-card' });
    if (start > 0) {
      pages.set('previousSubtitles', start - pageSize);
      fields.push(action('previousSubtitles', tr('Previous subtitles'), tr('Show previous subtitles?')));
    }
    for (const [i, candidate] of rows.slice(start, start + pageSize).entries()) offer(candidate, start + i);
    if (rows.length > start + pageSize) {
      pages.set('nextSubtitles', start + pageSize);
      fields.push(action('nextSubtitles', tr('Next subtitles'), tr('Show next subtitles?')));
    }
  }

  /** @param {string} id @param {Readonly<Record<string, unknown>>} draft */
  async function command(id, draft) {
    const { queryLanguage, exactMatch, queryForced, queryImpaired } = draft;
    if (Object.keys(draft).length !== 4 || !isFilter(queryForced) || !isFilter(queryImpaired)
      || typeof exactMatch !== 'boolean' || typeof queryLanguage !== 'string'
      || !choices.some(option => option.value === queryLanguage)) throw new Error('invalid-setting');
    if (id === 'searchSubtitles') return { search: { language: queryLanguage, perfect: exactMatch,
      forced: queryForced, impaired: queryImpaired, start: 0 } };
    if (!search || queryLanguage !== search.language || exactMatch !== search.perfect
      || queryForced !== search.forced || queryImpaired !== search.impaired) throw new Error('invalid-setting');
    const selected = previews.get(id);
    if (selected) {
      await verify(selected.candidate);
      const response = await request('Providers/Subtitles/Subtitles/' + encodeURIComponent(selected.candidate.id), { timeoutMs: 120000 });
      const data = await subtitlePreview(response);
      return { search: { ...search, preview: { ...selected, data, page: 0 } } };
    }
    if (search.preview) {
      if (id === 'subtitleResults') return { search: { ...search, preview: undefined } };
      const page = search.preview.page + (id === 'nextPreview' ? 1 : id === 'previousPreview' ? -1 : 0);
      if (page !== search.preview.page && page >= 0 && page < search.preview.data.offsets.length) {
        return { search: { ...search, preview: { ...search.preview, page } } };
      }
    }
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
