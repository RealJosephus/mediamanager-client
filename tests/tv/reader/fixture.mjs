import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function readerFixture(directory, userId, token) {
  const books = await Promise.all([
    ['EPUB chapters', 'text.epub'], ['ZIP comic', 'pages.cbz'], ['RAR comic', 'solid-rar5.cbr'],
    ['Solid 7z comic', 'pages.cb7'], ['Tar comic', 'pages.cbt'], ['PDF pages', 'layout.pdf'],
    ['Locked PDF', 'password-protected.pdf'],
  ].map(async ([Name, name], index) => {
    const format = name.split('.').at(-1), locked = name === 'password-protected.pdf';
    // Two original 128x72 single-color BMPs, packed with rar -ma5 -s -m5.
    const file = format === 'cbr' ? new URL(name, import.meta.url)
      : locked ? new URL('../../browser/fixtures/' + name, import.meta.url) : join(directory, name);
    const bytes = await readFile(file);
    return { Id: (16 + index).toString(16).repeat(16), Name, name, format, bytes, ticks: 0, played: false,
      runtime: locked || format === 'cbt' ? null : format === 'epub' ? 10000000 : 20000 };
  }));
  return function handle({ req, res, path, query, body, record }) {
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    const catalog = path === 'Users/' + userId + '/Items' && query.get('IncludeItemTypes') === 'Book';
    const book = books.find(b => [`Items/${b.Id}/File`, `Users/${userId}/Items/${b.Id}`, `UserItems/${b.Id}/UserData`].includes(path));
    if (!catalog && !book) return false;
    const file = path.endsWith('/File');
    if (file ? query.get('ApiKey') !== token : !req.headers.authorization?.includes(`Token="${token}"`)) {
      record({ reader: 'forbidden' }); json(403, {}); return true;
    }
    if (catalog) {
      const term = query.get('SearchTerm')?.toLowerCase() ?? '', offset = Number(query.get('StartIndex') ?? 0);
      const rows = books.filter(b => b.Name.toLowerCase().includes(term));
      record({ reader: 'catalog', userId, offset, term });
      json(200, { Items: rows.slice(offset, offset + Number(query.get('Limit') || 100)).map(({ Id, Name }) => ({ Id, Name, Type: 'Book' })),
        TotalRecordCount: rows.length });
    } else if (file) {
      const { bytes, format } = book;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = Number(range?.[1] ?? 0), end = Math.min(range?.[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1);
      record({ reader: 'file', title: book.Name, range: !!range, start, end, size: bytes.length });
      if ((!range && ['cbz', 'epub'].includes(format)) || start > end) { res.writeHead(416).end(); return true; }
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
      res.writeHead(range ? 206 : 200, { 'Content-Type': format === 'pdf' ? 'application/pdf' : 'application/octet-stream',
        // A valid 206 and Content-Range suffice even when the source omits Accept-Ranges.
        ...(format === 'pdf' ? { 'Accept-Ranges': 'bytes' } : {}), 'Content-Length': end + 1 - start, 'ETag': '"reader-' + book.Id + '"' })
        .end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    } else if (req.method === 'POST' && path.endsWith('/UserData')) {
      record({ reader: 'save', userId, title: book.Name, ticks: body.PlaybackPositionTicks, played: body.Played === true });
      if (!book.runtime || !Number.isSafeInteger(body.PlaybackPositionTicks)) json(400, {});
      else { book.ticks = body.PlaybackPositionTicks; book.played ||= body.Played === true; json(200, {}); }
    } else {
      record({ reader: 'manifest', title: book.Name, userId });
      json(200, { Type: 'Book', Id: book.Id, Name: book.Name, Path: '/' + book.name, ReadingDirection: book.format === 'cbz' ? 'rtl' : 'ltr', RunTimeTicks: book.runtime,
        UserData: { PlaybackPositionTicks: book.ticks, Played: book.played } });
    }
    return true;
  };
}
