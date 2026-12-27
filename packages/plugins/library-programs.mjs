// @ts-check
import { programBadges } from './recording.mjs';
import { image } from './presentation-cards.mjs';
import { orders } from './presentation-settings.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceProgramFilter} Filter */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceSession} Session */
/** @typedef {Record<string, any>} Row */
/** @typedef {(path: string, query: URLSearchParams) => Promise<{ Items: Row[], TotalRecordCount?: number }>} Read */

const categories = { movie: 'IsMovie', series: 'IsSeries', kids: 'IsKids', news: 'IsNews', sports: 'IsSports' };

/**
 * @param {Read} read @param {string} userId @param {(value: unknown) => string} identifier
 * @param {(path: string) => URL} resolveUrl
 * @param {{ channelOrder?: boolean, tagRoot?: string }} [options]
 */
export function guideChannels(read, userId, identifier, resolveUrl, { channelOrder, tagRoot } = {}) {
  /** @param {unknown} value */
  function tagId(value) {
    const id = identifier(value);
    if (id.includes(',')) throw new Error('response');
    return id;
  }
  /** @type {NonNullable<Session['listChannelTags']>} */
  async function listChannelTags(offset, limit, search) {
    if (!tagRoot || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 ||
        typeof search !== 'string') throw new Error('request');
    const query = new URLSearchParams({ UserId: userId, SortBy: 'SortName', SortOrder: 'Ascending',
      EnableImages: 'false', EnableUserData: 'false', StartIndex: String(offset), Limit: String(limit) });
    if (search.trim()) query.set('SearchTerm', search.trim());
    const page = await read(tagRoot + 'ChannelTags', query);
    return page.Items.map(tag => {
      if (typeof tag?.Name !== 'string' || !tag.Name.trim()) throw new Error('response');
      return { id: tagId(tag.Id), name: tag.Name };
    });
  }
  /** @param {boolean} favorites @returns {NonNullable<Session['listChannels']>} */
  const listing = favorites => async (offset = 0, limit = 40, settings = {}) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error('response');
    const query = new URLSearchParams({ UserId: userId, AddCurrentProgram: 'true', EnableUserData: 'true',
      StartIndex: String(offset), Limit: String(limit) });
    if (favorites) query.set('IsFavorite', 'true');
    const selected = settings.tagIds;
    if (selected?.length) {
      if (!tagRoot) throw new Error('unsupported');
      query.set('TagIds', [...new Set(selected.map(tagId))].join(','));
    }
    if (channelOrder && settings.guideOrder !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(orders, settings.guideOrder)) throw new Error('request');
      query.set('SortBy', orders[settings.guideOrder]);
      query.set('SortOrder', settings.guideOrder === 'recent' ? 'Descending' : 'Ascending');
    } else query.set('EnableFavoriteSorting', 'true');
    if (settings.guideChannelStyle === 'name') query.set('EnableImages', 'false');
    else query.set('EnableImageTypes', 'Primary');
    const page = await read((selected?.length ? tagRoot : 'LiveTv/') + 'Channels', query);
    return page.Items.map(channel => {
      const favorite = channel.UserData?.IsFavorite;
      if (typeof channel.Name !== 'string' || (favorites && favorite !== true)) throw new Error('response');
      const id = identifier(channel.Id);
      const logoUrl = settings.guideChannelStyle !== 'name' && channel.ImageTags?.Primary
        ? image(resolveUrl('./'), id, 'Primary', channel.ImageTags.Primary, 240) : undefined;
      return { id, name: channel.Name, number: channel.ChannelNumber ?? channel.Number,
        ...(typeof favorite === 'boolean' && { favorite }), ...(logoUrl && { logoUrl }),
        currentProgramTitle: channel.CurrentProgram?.Name };
    });
  };
  return { listChannels: listing(false), listFavoriteChannels: listing(true), ...(tagRoot ? { listChannelTags } : {}) };
}

/**
 * An airing page is a ranked prefix. Jellyfin scores a window of programs,
 * ignores StartIndex, and reports the window size as TotalRecordCount.
 * Look one ahead in rank order. For future listings Jellyfin delegates to
 * Programs, but its Recommended controller drops StartIndex before 10.11.
 * Request that ordered listing directly so even old servers page in SQL.
 * @param {Read} read @param {URLSearchParams} query @param {Filter} filter @param {number} offset @param {number} limit
 */
export async function suggestedPage(read, query, filter, offset, limit) {
  const airing = filter.when === 'now';
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 ||
    offset + limit >= 2147483647 || !airing && filter.when !== 'upcoming') throw new Error('request');
  if (filter.category !== undefined) {
    if (!Object.hasOwn(categories, filter.category)) throw new Error('request');
    query.set(categories[filter.category], 'true');
  }
  if (airing) query.set('IsAiring', 'true');
  else {
    if (!query.has('MinStartDate')) throw new Error('request');
    query.set('HasAired', 'false');
    query.set('SortBy', 'StartDate');
    query.set('SortOrder', 'Ascending');
  }
  query.set('Fields', [query.get('Fields'), 'ChannelInfo'].filter(Boolean).join(','));
  query.set('StartIndex', String(airing ? 0 : offset));
  query.set('Limit', String((airing ? offset : 0) + limit + 1));
  query.set('EnableTotalRecordCount', 'false');
  const page = await read(airing ? 'LiveTv/Programs/Recommended' : 'LiveTv/Programs', query);
  if (!Array.isArray(page?.Items)) throw new Error('response');
  const start = airing ? offset : 0;
  const more = page.Items.length > start + limit;
  const Items = page.Items.slice(start, start + limit);
  return { Items, next: more ? offset + limit : null };
}

/**
 * @param {Read} read @param {(path: string) => Promise<Response>} request
 * @param {string} userId @param {(value: unknown) => string} identifier
 * @param {(value: unknown) => string} instant @param {boolean} explicitNewFlag
 */
export function guidePrograms(read, request, userId, identifier, instant, explicitNewFlag) {
  /** @type {NonNullable<Session['guideRange']>} */
  const guideRange = async () => {
    const info = await (await request('LiveTv/GuideInfo')).json();
    const startIso = instant(info?.StartDate), endIso = instant(info?.EndDate);
    if (Date.parse(endIso) <= Date.parse(startIso)) throw new Error('response');
    return { startIso, endIso };
  };

  /** @param {unknown} value */
  function timerLink(value) {
    if (value == null || value === '' || value === '00000000000000000000000000000000'
      || value === '00000000-0000-0000-0000-000000000000') return undefined;
    return identifier(value);
  }

  /** @param {Row} row @returns {import('../plugin-sdk/src/index.ts').SourceEpgProgram} */
  function program(row) {
    const channelId = identifier(row.ChannelId), id = identifier(row.Id);
    if (typeof row.Name !== 'string') throw new Error('response');
    return { id, channelId, title: row.Name, overview: row.Overview ?? undefined,
      startIso: instant(row.StartDate), endIso: instant(row.EndDate), isSeries: row.IsSeries === true,
      timerId: timerLink(row.TimerId), seriesTimerId: timerLink(row.SeriesTimerId), ...programBadges(row, explicitNewFlag) };
  }

  /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['epgGrid']>} */
  const epgGrid = async (startIso, endIso, channelIds) => {
    const start = instant(startIso), end = instant(endIso);
    if (end <= start) throw new Error('response');
    if (channelIds && !channelIds.length) return [];
    const query = new URLSearchParams({ UserId: userId, MinEndDate: start, MaxStartDate: end, Fields: 'Overview',
      SortBy: 'StartDate', SortOrder: 'Ascending', Limit: '100', EnableTotalRecordCount: 'true' });
    if (channelIds) query.set('ChannelIds', channelIds.map(identifier).join(','));
    /** @type {Map<string, import('../plugin-sdk/src/index.ts').SourceEpgProgram>} */
    const programs = new Map();
    const seenPages = new Set();
    for (let offset = 0;;) {
      query.set('StartIndex', String(offset));
      const page = await read('LiveTv/Programs', query);
      if (!page.Items.length) break;
      const signature = JSON.stringify(page.Items.map(row => row.Id));
      if (seenPages.has(signature)) throw new Error('response');
      seenPages.add(signature);
      for (const row of page.Items) {
        const item = program(row);
        if (item.endIso <= item.startIso || item.startIso >= end || item.endIso <= start ||
          channelIds && !channelIds.includes(item.channelId)) continue;
        programs.set(item.id, item);
      }
      offset += page.Items.length;
      if (page.TotalRecordCount !== undefined && Number.isSafeInteger(page.TotalRecordCount) ? offset >= page.TotalRecordCount : page.Items.length < 100) break;
    }
    return [...programs.values()].sort((a, b) => a.startIso.localeCompare(b.startIso) || a.endIso.localeCompare(b.endIso) || a.id.localeCompare(b.id));
  };

  /** @param {Row} row @returns {import('../plugin-sdk/src/index.ts').SourceSuggestedProgram} */
  function withChannel(row) {
    const item = program(row);
    if (item.endIso <= item.startIso) throw new Error('response');
    const number = row.ChannelNumber == null ? undefined : String(row.ChannelNumber);
    const name = typeof row.ChannelName === 'string' && row.ChannelName.trim() ? row.ChannelName : number;
    if (!name) throw new Error('response');
    return { ...item, channel: { id: item.channelId, name, number: number === name ? undefined : number } };
  }

  /** @type {NonNullable<Session['programDetails']>} */
  const programDetails = async id => {
    const query = new URLSearchParams({ UserId: userId });
    const row = await (await request('LiveTv/Programs/' + encodeURIComponent(identifier(id)) + '?' + query)).json();
    if (row?.Id !== id) throw new Error('broadcast-changed');
    if (typeof row.ChannelName === 'string' && row.ChannelName.trim()) return withChannel(row);
    const channelId = identifier(row.ChannelId);
    const channel = await (await request('LiveTv/Channels/' + encodeURIComponent(channelId) + '?' + query)).json();
    if (channel?.Id !== channelId) throw new Error('broadcast-changed');
    return withChannel({ ...row, ChannelName: channel.Name, ChannelNumber: channel.ChannelNumber ?? channel.Number ?? row.ChannelNumber });
  };

  /** @type {NonNullable<Session['listSuggestedPrograms']>} */
  const listSuggestedPrograms = async (filter, offset, limit) => {
    const query = new URLSearchParams({ UserId: userId, Fields: 'Overview', EnableImages: 'false' });
    // On 10.11.11 IsAiring=false requires a future start AND a past end.
    // GuideInfo starts at the server clock. A strict start bound also
    // excludes an in-progress show on a device with a skewed clock.
    if (filter.when === 'upcoming') {
      const { startIso } = await guideRange();
      query.set('MinStartDate', new Date(Date.parse(startIso) + 1).toISOString());
    }
    const page = await suggestedPage(read, query, filter, offset, limit);
    const entries = page.Items.map(withChannel);
    return { entries, next: page.next };
  };
  return { guideRange, epgGrid, listSuggestedPrograms, programDetails };
}
