// @ts-check

import { fieldValueIssue } from '../plugin-sdk/src/ui-values.ts';
import { calendarDate, checkExternalId, choices, completeChoices, distinctNames, durationText, durationUnits,
  fieldLocks, namedItem, records, strings, text } from './metadata-values.mjs';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaOption} Choice */
/** @typedef {{id: string, title: string, fields: Field[]}} Group */
/** @typedef {Record<string, any>} Row */
/** @typedef {{linked: boolean, originalLanguage: boolean, dateLocks: boolean, requireLists?: boolean, lockIds?: Readonly<Record<string, number>>}} Profile */
/** @typedef {(body: Row, value: any) => void} Write */

const video = new Set(['Movie', 'Video', 'MusicVideo', 'Trailer', 'Episode']);
const credits = new Set([...video, 'Series', 'Season', 'Book', 'Audio', 'AudioBook', 'MusicAlbum', 'BoxSet']);
const jobs = ['Actor', 'Director', 'Writer', 'Producer', 'GuestStar', 'Composer', 'Conductor', 'Lyricist', 'Arranger',
  'Engineer', 'Mixer', 'Remixer', 'Creator', 'Artist', 'AlbumArtist', 'Author', 'Illustrator', 'Penciller', 'Inker',
  'Colorist', 'Letterer', 'CoverArtist', 'Editor', 'Translator', 'Narrator', 'Unknown'];
const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const optionNames = new Map([
  ['GuestStar', 'Guest star'], ['AlbumArtist', 'Album artist'], ['CoverArtist', 'Cover artist'],
  ['HalfSideBySide', 'Half side by side'], ['FullSideBySide', 'Full side by side'],
  ['HalfTopAndBottom', 'Half top and bottom'], ['FullTopAndBottom', 'Full top and bottom'],
]);

// Preserve all replace-on-omission properties. Jellyfin commits credits
// independently and recalculates inherited fields for some collection
// types, so leave optional relation arrays absent until explicitly changed.
/** @param {Row} item @param {Profile} profile */
function replacement(item, { linked, requireLists }) {
  const keys = ['Id', 'Name', 'OriginalTitle', 'OriginalLanguage', 'ForcedSortName', 'CommunityRating', 'CriticRating',
    'IndexNumber', 'ParentIndexNumber', 'Overview', 'EndDate', 'PremiereDate', 'DateCreated', 'ProductionYear',
    'OfficialRating', 'CustomRating', 'PreferredMetadataCountryCode', 'PreferredMetadataLanguage', 'LockData'];
  if (item.Type === 'Episode') keys.push('AirsBeforeEpisodeNumber', 'AirsAfterSeasonNumber', 'AirsBeforeSeasonNumber');
  if (video.has(item.Type)) keys.push('AspectRatio', 'Video3DFormat');
  if (['Series', 'BoxSet'].includes(item.Type)) keys.push('DisplayOrder');
  if (item.Type === 'Series') keys.push('RunTimeTicks', 'Status');
  if (['Audio', 'MusicVideo', 'AudioBook'].includes(item.Type)) keys.push('Album');
  if (linked) keys.push('Type', 'SortName', 'SortIndexNumber', 'SortParentIndexNumber', 'TagItems', 'Tags', 'GenreItems',
    'Genres', 'Studios', 'People', 'ProductionLocations', 'Taglines', 'ProviderIds', 'LockedFields', 'ArtistItems',
    'Composers', 'AlbumArtists', 'AirDays', 'AirTime', 'SeriesName', 'DisplayOrder');
  const body = /** @type {Row} */ (Object.fromEntries(keys.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]])));
  // Jellyfin 10.x replaces Genres and reads both Tags and ProviderIds
  // unconditionally, even for a scalar change. Use the fresh detail snapshot.
  if (requireLists) {
    body.Genres = strings(item.Genres);
    body.Tags = strings(item.Tags);
    body.ProviderIds = item.ProviderIds ?? {};
  }
  return body;
}

/** @param {Translate} tr @param {Row} item @param {Row} info @param {Profile} profile */
export function metadataForm(tr, item, info, profile) {
  const { linked, originalLanguage, dateLocks, lockIds } = profile;
  const type = text(item.Type);
  /** @type {Record<string, unknown>} */
  const values = {};
  /** @type {Row} */
  const baseline = {};
  /** @type {Map<string, {field: Field, write: Write}>} */
  const writers = new Map();
  /** @type {Group[]} */
  const sections = [];
  /** @param {string} id @param {string} title */
  function section(id, title) {
    /** @type {Group} */
    const group = { id, title: tr(title), fields: [] };
    sections.push(group);
    return group;
  }
  /** @param {Group} group @param {Field} field @param {unknown} value @param {Write} write @param {unknown} [compare] */
  function input(group, field, value, write, compare = value) {
    if (writers.has(field.id)) throw new Error('response');
    group.fields.push(field);
    values[field.id] = value;
    baseline[field.id] = JSON.stringify(compare);
    writers.set(field.id, { field, write });
  }
  /** @param {Group} group @param {string} id @param {string} title @param {string} key @param {Partial<Field>} [extra] */
  function line(group, id, title, key, extra = {}) {
    input(group, { id, label: tr(title), kind: 'text', ...extra }, text(item[key]), (body, raw) => {
      const value = extra.multiline ? text(raw) : text(raw).trim();
      if (extra.required && !value) throw new Error('invalid-setting');
      body[key] = value || null;
      if (linked && key === 'ForcedSortName') body.SortName = value || null;
    });
  }
  /** @param {Group} group @param {string} id @param {string} title @param {string} key
   * @param {number} [max] @param {number} [min] @param {number} [step] */
  function numeric(group, id, title, key, max = 2147483647, min = 0, step = 1) {
    const value = item[key] == null ? '' : Number(item[key]);
    if (value !== '' && !Number.isFinite(value)) throw new Error('response');
    input(group, { id, label: tr(title), kind: 'number', min, max, step }, value,
      (body, value) => { body[key] = value === '' ? null : value; });
  }
  /** @param {readonly string[]} terms */
  const options = terms => terms.map(value => ({ value, label: tr(optionNames.get(value) ?? value) }));
  /** @param {Group} group @param {string} id @param {string} title @param {string} key
   * @param {Choice[]} list @param {string} [description] */
  function select(group, id, title, key, list, description) {
    const current = text(item[key]);
    const options = completeChoices([{ value: '', label: tr('Not set') }, ...list], [current]);
    input(group, { id, label: tr(title), kind: 'select', required: false, options, description }, current, (body, value) => {
      body[key] = value || null;
    });
  }
  /** @param {Group} group @param {string} id @param {string} title @param {string} key */
  function date(group, id, title, key) {
    const original = text(item[key]);
    input(group, { id, label: tr(title), kind: 'text', description: tr('Use YYYY-MM-DD.'), required: key === 'DateCreated' },
      original.slice(0, 10), (body, value) => { body[key] = calendarDate(text(value).trim(), original); }, original);
  }
  const main = section('identification', 'Title and description');
  line(main, 'title', 'Title', 'Name', { required: true });
  line(main, 'sortTitle', 'Sort title', 'ForcedSortName');
  if (type !== 'Person') line(main, 'originalTitle', 'Original title', 'OriginalTitle');
  const cultures = choices(info.Cultures, 'TwoLetterISOLanguageName');
  if (originalLanguage) select(main, 'originalLanguage', 'Original language', 'OriginalLanguage', cultures);
  if (video.has(type) || ['Series', 'BoxSet', 'Book'].includes(type)) {
    const taglines = strings(item.Taglines);
    input(main, { id: 'tagline', label: tr('Tagline'), kind: 'text' }, taglines[0] ?? '',
      (body, value) => { body.Taglines = [...(value.trim() ? [value.trim()] : []), ...taglines.slice(1)]; });
  }
  line(main, 'overview', 'Overview', 'Overview', { multiline: true });
  if (video.has(type)) {
    line(main, 'aspectRatio', 'Aspect ratio', 'AspectRatio');
    select(main, 'stereoFormat', '3D format', 'Video3DFormat',
      options(['HalfSideBySide', 'FullSideBySide', 'HalfTopAndBottom', 'FullTopAndBottom', 'MVC']));
  }
  const release = section('release', 'Dates and ratings');
  if (item.DateCreated) date(release, 'added', 'Date added', 'DateCreated');
  date(release, 'premiere', type === 'Person' ? 'Date of birth' : 'Release date', 'PremiereDate');
  if (type === 'Series' || type === 'Person' || item.EndDate) date(release, 'end', type === 'Person' ? 'Date of death' : 'End date', 'EndDate');
  if (type !== 'Person') {
    numeric(release, 'year', 'Production year', 'ProductionYear', 9999, 1);
    numeric(release, 'rating', 'Community rating', 'CommunityRating', 10, 0, 0.01);
    numeric(release, 'critics', 'Critic rating', 'CriticRating', 100, 0, 0.01);
    const ratings = choices(info.ParentalRatingOptions, 'Name');
    select(release, 'officialRating', 'Official rating', 'OfficialRating', ratings);
    select(release, 'customRating', 'Custom rating', 'CustomRating', ratings);
  }
  if (['Series', 'Season', 'Episode', 'BoxSet'].includes(type)) {
    const order = section('sequence', 'Series and ordering');
    if (type === 'Series') {
      select(order, 'status', 'Series status', 'Status', options(['Continuing', 'Ended', 'Unreleased']));
      input(order, { id: 'runtime', label: tr('Episode duration'), kind: 'text', description: tr('Use hours, minutes and seconds (HH:MM:SS).') },
        durationText(item.RunTimeTicks), (body, value) => { body.RunTimeTicks = durationUnits(text(value).trim()); });
      if (!linked) {
        const weekdays = strings(item.AirDays);
        input(order, { id: 'weekdays', label: tr('Air days'), kind: 'multiselect', options: completeChoices(options(days), weekdays) },
          weekdays, (body, value) => { body.AirDays = value; if (!Object.hasOwn(body, 'AirTime')) body.AirTime = item.AirTime; });
        input(order, { id: 'airTime', label: tr('Air time'), kind: 'text' }, text(item.AirTime),
          (body, value) => { body.AirTime = text(value).trim() || null; body.AirDays ??= weekdays; });
        const orders = [['originalAirDate', 'Original air date'], ['absolute', 'Absolute order'], ['dvd', 'DVD'],
          ['digital', 'Digital'], ['storyArc', 'Story arc'], ['production', 'Production order'], ['tv', 'TV'],
          ['alternate', 'Alternate order'], ['regional', 'Regional'], ['altdvd', 'Alternate DVD']];
        select(order, 'displayOrder', 'Episode order', 'DisplayOrder', orders.map(([value, name]) =>
          ({ value: /** @type {string} */ (value), label: tr(/** @type {string} */ (name)) })),
        tr('Changing the episode order triggers a full metadata refresh.'));
      }
    } else if (type === 'BoxSet') {
      select(order, 'displayOrder', 'Display order', 'DisplayOrder', [
        { value: 'Default', label: tr('Date modified') }, { value: 'SortName', label: tr('Sort title') },
        { value: 'PremiereDate', label: tr('Release date') }]);
    } else {
      if (originalLanguage) line(order, 'seriesName', 'Series title', 'SeriesName');
      numeric(order, 'number', type === 'Season' ? 'Season number' : 'Episode number', 'IndexNumber');
      if (type === 'Episode') {
        numeric(order, 'seasonNumber', 'Season number', 'ParentIndexNumber');
        if (linked) {
          numeric(order, 'sortSeason', 'Sort season number', 'SortParentIndexNumber');
          numeric(order, 'sortEpisode', 'Sort episode number', 'SortIndexNumber');
        } else {
          numeric(order, 'beforeSeason', 'Airs before season', 'AirsBeforeSeasonNumber');
          numeric(order, 'beforeEpisode', 'Airs before episode', 'AirsBeforeEpisodeNumber');
          numeric(order, 'afterSeason', 'Airs after season', 'AirsAfterSeasonNumber');
        }
      }
    }
  }

  /** @param {Group} group @param {string} id @param {string} title @param {string} key
   * @param {string} column @param {boolean} [pairs] @param {string} [other] */
  function names(group, id, title, key, column, pairs = false, other) {
    const original = pairs ? records(item[key]) : [];
    const list = pairs ? original.map(entry => text(entry.Name)) : strings(item[key]);
    input(group, { id, label: tr(title), kind: 'record-list', columns: [{ id: 'name', label: tr(column), required: true }] },
      list.map(name => ({ name })), (body, value) => {
        const changed = distinctNames(records(value));
        body[key] = pairs ? changed.map(name => namedItem(original, name)) : changed;
        if (other) body[other] = changed;
      }, [item[key], other && item[other]]);
  }
  if (['Audio', 'AudioBook', 'MusicAlbum', 'MusicVideo'].includes(type)) {
    const music = section('music', 'Album and artists');
    if (type !== 'MusicAlbum') {
      line(music, 'album', 'Album title', 'Album');
      numeric(music, 'track', 'Track number', 'IndexNumber');
      numeric(music, 'disc', 'Disc number', 'ParentIndexNumber');
    }
    names(music, 'artists', 'Artists', 'ArtistItems', 'Artist name', true);
    if (type !== 'MusicVideo') names(music, 'albumArtists', 'Album artists', 'AlbumArtists', 'Artist name', true);
    if (linked) names(music, 'composers', 'Composers', 'Composers', 'Artist name', true);
  }
  const categories = section('categories', 'Classification');
  if (linked && Array.isArray(item.TagItems)) names(categories, 'tags', 'Tags', 'TagItems', 'Tag', true, 'Tags');
  else names(categories, 'tags', 'Tags', 'Tags', 'Tag');
  if (type !== 'Person') {
    if (linked && Array.isArray(item.GenreItems)) names(categories, 'genres', 'Genres', 'GenreItems', 'Genre', true, 'Genres');
    else names(categories, 'genres', 'Genres', 'Genres', 'Genre');
    names(categories, 'studios', 'Studios', 'Studios', 'Studio name', true);
  }
  names(categories, 'locations', type === 'Person' ? 'Birthplace' : 'Production locations', 'ProductionLocations', 'Location');

  if (credits.has(type)) {
    const group = section('credits', 'Cast and crew');
    const people = records(item.People);
    const permitted = linked ? ['Actor', 'Director', 'Writer', 'Producer', 'GuestStar', 'Composer']
      : jobs.filter(job => job !== 'Narrator' || originalLanguage);
    const rows = people.map(person => ({ name: text(person.Name), job: text(person.Type) || 'Unknown', role: text(person.Role) }));
    input(group, { id: 'people', label: tr('Credits'), kind: 'record-list', columns: [
      { id: 'name', label: tr('Person name'), required: true },
      { id: 'job', label: tr('Credit type'), required: true, options: completeChoices(options(permitted), rows.map(row => row.job)) },
      { id: 'role', label: tr('Character or role') },
    ] }, rows, (body, value) => {
      const used = new Set();
      body.People = records(value).map(row => {
        const Name = text(row.name).trim(), Type = text(row.job), Role = text(row.role).trim();
        const identity = JSON.stringify([Name.toUpperCase(), Type, Role.toUpperCase()]);
        if (used.has(identity)) throw new Error('invalid-setting');
        used.add(identity);
        const person = people.find(original => original.Name === Name && original.Type === Type);
        return { ...(linked && person?.Id && { Id: person.Id }), Name, Type, Role: Role || null };
      });
    }, people.map(({ Id, Name, Type, Role, SortOrder }) => [Id, Name, Type, Role, SortOrder]));
  }

  const providers = section('providers', 'External identifiers');
  const ids = item.ProviderIds ?? {};
  if (Array.isArray(ids) || typeof ids !== 'object') throw new Error('response');
  const offered = records(info.ExternalIdInfos);
  const namesByKey = new Map(Object.keys(ids).map(key => [key.toLowerCase(), key]));
  if (namesByKey.size !== Object.keys(ids).length) throw new Error('response');
  /** @type {Map<string, string>} */
  const labels = new Map();
  for (const { Key, Name } of offered) {
    if (typeof Key !== 'string' || !Key.trim() || Key.includes('=')) continue;
    const provider = namesByKey.get(Key.toLowerCase()) ?? Key;
    namesByKey.set(Key.toLowerCase(), provider);
    labels.set(provider, typeof Name === 'string' && Name.trim() || provider);
  }
  for (const key of namesByKey.values()) {
    const current = Object.hasOwn(ids, key) ? text(ids[key]) : '';
    input(providers, { id: 'provider:' + encodeURIComponent(key.toLowerCase()), label: labels.get(key) ?? key, kind: 'text' },
      current, (body, value) => {
        const next = text(value).trim();
        checkExternalId(key, next);
        body.ProviderIds = { ...(body.ProviderIds ?? ids), [key]: next };
        if (!next) delete body.ProviderIds[key];
      }, [current, labels.has(key)]);
  }

  const settings = section('settings', 'Metadata settings');
  select(settings, 'language', 'Preferred metadata language', 'PreferredMetadataLanguage', cultures);
  select(settings, 'country', 'Preferred metadata country', 'PreferredMetadataCountryCode', choices(info.Countries, 'TwoLetterISORegionName'));
  const inherited = ['Series', 'Season', 'MusicAlbum'].includes(type);
  if (inherited) {
    const tags = categories.fields[0];
    if (tags) tags.description = tr('Saving this item can also update ratings and tags on its children.');
  }
  input(settings, { id: 'locked', label: tr('Lock metadata'), kind: 'switch',
    description: inherited || item.IsFolder ? tr('Changing this lock also changes the lock on child items.') : undefined },
  item.LockData === true, (body, value) => { body.LockData = value; });
  /** @type {Record<string, string>} */
  const locks = { Name: 'Title', Overview: 'Overview', Genres: 'Genres', Tags: 'Tags', Studios: 'Studios', OfficialRating: 'Official rating' };
  if (credits.has(type)) locks.Cast = 'Cast and crew';
  if (!linked) {
    locks.ProductionLocations = type === 'Person' ? 'Birthplace' : 'Production locations';
    if (type === 'Series') locks.Runtime = 'Episode duration';
  }
  const extended = { OriginalTitle: 'Original title', SortName: 'Sort title', CommunityRating: 'Community rating',
    CriticRating: 'Critic rating', Tagline: 'Tagline', PremiereDate: 'Release date', ProductionYear: 'Production year' };
  for (const [name, label] of Object.entries(extended)) {
    const available = linked && (dateLocks || !['PremiereDate', 'ProductionYear'].includes(name));
    if (available || (lockIds && Object.hasOwn(lockIds, name))) locks[name] = label;
  }
  if (linked && type === 'Episode') Object.assign(locks, { SortParentIndexNumber: 'Sort season number', SortIndexNumber: 'Sort episode number' });
  const { selected: locked, unknown, encode } = fieldLocks(item.LockedFields, linked, lockIds);
  input(settings, { id: 'fieldLocks', kind: 'multiselect', label: tr('Locked fields'),
    description: unknown.length ? tr('Other field locks from this server will be kept.') : undefined,
    options: completeChoices(Object.entries(locks).map(([value, name]) => ({ value, label: tr(name) })), locked) },
  locked, (body, value) => { body.LockedFields = encode(value); }, [locked, unknown]);

  /** @param {Row} before @param {Readonly<Record<string, unknown>>} changes */
  function apply(before, changes) {
    const body = replacement(item, profile);
    for (const [id, value] of Object.entries(changes)) {
      const writer = writers.get(id);
      if (!Object.hasOwn(before, id)) throw new Error('forbidden');
      if (!writer) throw new Error('configuration-changed');
      if (before[id] !== baseline[id]) throw new Error('configuration-changed');
      if (value === undefined || fieldValueIssue(writer.field, value)) throw new Error('invalid-setting');
      writer.write(body, value);
    }
    return body;
  }
  return { schema: { version: /** @type {const} */ (1), sections: sections.filter(section => section.fields.length) },
    values, editableFields: [...writers.keys()], baseline, apply };
}
