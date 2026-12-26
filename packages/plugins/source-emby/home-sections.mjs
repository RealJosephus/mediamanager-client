// @ts-check
import { kindOf, sectionStyle, viewType } from '../home-layout.mjs';
import { checkedId, included, validId } from '../presentation-cards.mjs';
import { applyCriteria, candidates, criteria, lookups, readCriteria } from './home-criteria.mjs';

/** @typedef {import('../../plugin-sdk/src/index.ts').SourceHomeBlock} Block */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceHomeChoice} Choice */
/** @typedef {Record<string, any>} Row */

const types = ['userviews', 'resume', 'resumeaudio', 'latestmediablock', 'collections', 'playlists', 'boxset', 'playlist', 'items',
  'latestmoviereleases', 'latestepisodereleases', 'onnow', 'activerecordings'];
const choices = types.map(type => /** @type {Choice} */ (kindOf(type)));

/** @param {Row} row @param {Row[]} sources @returns {Block} */
function block(row, sources) {
  const value = kindOf(row.SectionType);
  const known = value !== 'unknown' && value !== 'default' && value !== 'none' && value !== 'library-buttons';
  return {
    id: checkedId(row.Id), value, title: typeof row.CustomName === 'string' ? row.CustomName : undefined,
    viewType: viewType(row, known ? value : 'information', undefined), ...sectionStyle(row),
    display: row.DisplayMode === 'tv' ? 'television' : row.DisplayMode === 'mobile,desktop' ? 'standard' : 'always',
    excludedLibraries: sources.filter(item => included(item, row.ExcludedFolders)).map(item => item.Id),
    parentId: validId(row.ParentId) ? row.ParentId : undefined, includeNextUp: row.IncludeNextUpInResume !== false,
    parentTitle: typeof row.ParentItem?.Name === 'string' ? row.ParentItem.Name : undefined,
    criteria: value === 'items' ? readCriteria(row) : undefined,
  };
}

/** @param {readonly string[]} left @param {readonly string[]} right */
function sameSet(left, right) {
  return left.length === right.length && left.every(id => right.includes(id));
}

/** @type {import('../presentation.mjs').SectionEditor['write']} */
function write(next, prior, sources, views, offered) {
  const before = prior && block(prior, sources);
  const type = types.find(type => kindOf(type) === next.value);
  if (!type) throw new Error('unsupported');
  if (before && (before.id !== next.id || before.value === 'unknown')) throw new Error('configuration-changed');
  const changedKind = before?.value !== next.value;
  // The server replaces the whole section. Keep its exact spelling, provider
  // metadata and unsupported presentation modes when editing another field.
  /** @type {Row} */
  const result = { ...prior, Id: next.id || null };
  if (changedKind) {
    result.SectionType = type;
    for (const key of ['Monitor', 'CollectionType', 'ItemTypes', 'Query', 'SortBy', 'SortOrder', 'RefreshInterval',
      'PremiumFeature', 'PremiumMessage', 'TextInfo', 'ParentItem']) delete result[key];
  }
  if (next.title !== before?.title) result.CustomName = next.title?.trim() ? next.title : null;
  if (next.viewType !== before?.viewType) {
    const mode = next.viewType;
    result.ViewType = mode === 'spotlight' || mode === 'list' || mode === 'buttons' ? mode : 'cards';
  }
  if (next.imagePreference !== before?.imagePreference) {
    result.ImageType = next.imagePreference === 'primary' ? 'Primary' : next.imagePreference === 'thumb' ? 'Thumb' : null;
  }
  if (next.direction !== before?.direction) {
    result.ScrollDirection = next.direction === 'vertical' ? 'Vertical' : next.direction === 'horizontal' ? 'Horizontal' : null;
  }
  if (next.display !== before?.display) {
    result.DisplayMode = next.display === 'television' ? 'tv' : next.display === 'standard' ? 'mobile,desktop' : null;
  }
  if (next.includeNextUp !== before?.includeNextUp) result.IncludeNextUpInResume = next.includeNextUp ?? true;
  if (next.value === 'playlist' || next.value === 'collection') {
    const id = checkedId(next.parentId);
    if ((changedKind || before?.parentId !== id) && !offered.get(next.value)?.has(id)) throw new Error('forbidden');
  } else if (next.parentId && next.parentId !== before?.parentId && !views.some(view => view.id === next.parentId)) {
    throw new Error('forbidden');
  }
  if (next.parentId !== before?.parentId) result.ParentId = next.parentId ? checkedId(next.parentId) : null;
  if (next.value === 'items' && next.criteria) applyCriteria(result, next.criteria, offered);
  if (next.excludedLibraries && !sameSet(next.excludedLibraries, before?.excludedLibraries ?? [])) {
    const excluded = next.excludedLibraries.map(id => {
      if (!views.some(view => view.id === id)) throw new Error('forbidden');
      return id;
    });
    const retained = Array.isArray(prior?.ExcludedFolders) ? prior.ExcludedFolders.filter((/** @type {string} */ id) =>
      !sources.some(item => included(item, [id]))) : [];
    result.ExcludedFolders = [...new Set([...excluded, ...retained])];
  }
  return result;
}

/** @type {import('../presentation.mjs').SectionEditor} */
export const sectionEditor = { choices, block, write, criteria, lookups, candidates, libraryParents: [] };
