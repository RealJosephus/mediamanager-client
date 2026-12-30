// @ts-check

/** @typedef {import('../plugin-sdk/src/index.ts').SourcePhotoEntry} Photo */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePhotoAlbumEntry} Album */
/** @typedef {Record<string, any>} Row */

/** @param {unknown} value */
function label(value) { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }
/** @param {unknown} value */
function date(value) {
  const raw = label(value);
  return raw && Number.isFinite(Date.parse(raw)) ? raw : undefined;
}
/** @param {unknown} value */
function numeric(value) { return typeof value === 'number' && Number.isFinite(value) ? value : undefined; }
/** @param {unknown} value */
function positive(value) { return (numeric(value) ?? 0) > 0 ? Number(value) : undefined; }

/**
 * @param {{ items: string; get(path: string, signal?: AbortSignal): Promise<any>; variant?: boolean; root: string | URL;
 * token(): string; isId(id: string): boolean; editor(row: Row): import('../plugin-sdk/src/index.ts').SourceItemEditor }} config
 */
export function photoLibrary({ items, get, variant, root, token, isId, editor }) {
  /** @param {Row} row @returns {Photo | Album | undefined} */
  function map(row) {
    const title = label(row?.Name), id = row?.Id;
    if (!title || typeof id !== 'string' || !isId(id) || row.PlayAccess === 'None') return;
    const tag = label(row.ImageTags?.Primary);
    /** @param {number} size */
    function image(size) {
      const url = new URL('Items/' + encodeURIComponent(id) + '/Images/Primary', root);
      url.search = new URLSearchParams({ MaxWidth: String(size), MaxHeight: String(size),
        [variant ? 'api_key' : 'ApiKey']: token() }).toString();
      if (tag) url.searchParams.set('tag', tag);
      return url.href;
    }
    if (row.Type === 'PhotoAlbum') return { kind: 'album', id, title, ...editor(row), thumbnailUrl: tag ? image(480) : undefined };
    if (row.Type !== 'Photo' || row.MediaType && String(row.MediaType).toLowerCase() !== 'photo') return;
    return { kind: 'photo', id, title, ...editor(row), imageUrl: image(4096), thumbnailUrl: image(480),
      takenAt: date(row.PremiereDate), createdAt: date(row.DateCreated), width: positive(row.Width), height: positive(row.Height),
      cameraMake: label(row.CameraMake), cameraModel: label(row.CameraModel), software: label(row.Software),
      apertureValue: numeric(row.Aperture), shutterSpeedValue: numeric(row.ShutterSpeed),
      exposureSeconds: positive(row.ExposureTime), focalLengthMm: positive(row.FocalLength), iso: positive(row.IsoSpeedRating) };
  }
  /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['photo']>} */
  async function photo(id) {
    if (!isId(id)) throw new Error('request');
    const entry = map(await get(items + '/' + encodeURIComponent(id)));
    if (!entry || entry.kind !== 'photo' || entry.id !== id) throw new Error('response');
    return entry;
  }
  /** @type {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['browsePhotos']>} */
  async function browsePhotos(search, offset, albumId, signal) {
    if (albumId && !isId(albumId) || !Number.isSafeInteger(offset) || offset < 0) throw new Error('request');
    const query = new URLSearchParams({ IncludeItemTypes: 'Photo,PhotoAlbum', Recursive: String(!albumId),
      Fields: variant ? 'DateCreated' : 'DateCreated,Width,Height', EnableUserData: 'false', EnableImages: 'true', EnableImageTypes: 'Primary',
      EnableTotalRecordCount: 'true', SortBy: 'SortName', StartIndex: String(offset), Limit: '40' });
    if (albumId) query.set('ParentId', albumId);
    if (search.trim()) query.set('SearchTerm', search.trim());
    const data = await get(items + '?' + query, signal);
    if (!Array.isArray(data.Items) || !Number.isSafeInteger(data.TotalRecordCount) || data.TotalRecordCount < 0) throw new Error('response');
    const entries = [];
    for (const row of data.Items) {
      const entry = map(row);
      if (entry) entries.push(entry);
    }
    // Count every server row, including companions excluded from the visible stills.
    const next = offset + data.Items.length;
    return { entries, next: data.Items.length && next < data.TotalRecordCount ? next : null };
  }
  return { photo, browsePhotos };
}
