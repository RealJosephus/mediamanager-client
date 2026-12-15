import type { WorkspaceBookmark, WorkspaceBookmarkFolder } from '@mediamanager/plugin-sdk';

export interface BookmarkPreview {
  items: { title: string; url: string; path: string[]; createdAt: number; importOrder: number }[];
  folders: WorkspaceBookmarkFolder[];
  skipped: number;
}

function pathOf(item: WorkspaceBookmark) {
  return item.folderPath ?? (item.folder ? [item.folder] : []);
}

function timestamp(element: Element, attribute: string, fallback: number) {
  const value = element.getAttribute(attribute);
  const time = Number(value) * 1000;
  return value && /^\d+$/.test(value) && Number.isSafeInteger(time) && time <= 8640000000000000 ? time : fallback;
}

/** Never attach imported markup to a document or resolve relative addresses.
 * Template contents are inert, including scripts, image sources and favicons. */
export async function readBookmarks(file: File, existing: readonly WorkspaceBookmark[],
  folders: readonly WorkspaceBookmarkFolder[]): Promise<BookmarkPreview> {
  if (file.size > 32 * 1024 * 1024) throw Error('size');
  const html = await file.text();
  if (!/<dl\b/i.test(html) || !/<dt\b/i.test(html) || !/NETSCAPE-Bookmark-file-1|<h1\b/i.test(html)) throw Error('format');
  const template = document.createElement('template');
  template.innerHTML = html;
  const nodes = template.content.querySelectorAll('dl,h3,a');
  if (nodes.length > 100001) throw Error('size');
  const paths = new Map<Element, string[]>();
  const known = new Set(folders.map(folder => JSON.stringify(folder.path)));
  const seen = new Set(existing.map(item => JSON.stringify([pathOf(item), item.url])));
  const preview: BookmarkPreview = { items: [], folders: [], skipped: 0 };
  const now = Date.now();
  let order = [...existing, ...folders].reduce((last, row) => Math.max(last, row.importOrder ?? 0), 0);
  let heading: Element | undefined;
  let entries = 0;
  for (const element of nodes) {
    const parent = element.parentElement?.closest('dl');
    const path = parent && paths.get(parent) || [];
    if (element.localName === 'h3') {
      heading = element;
    } else if (element.localName === 'dl') {
      if (!heading || !parent || heading.closest('dl') !== parent) {
        paths.set(element, path);
        continue;
      }
      const title = heading.textContent?.trim() || '';
      if (title.length > 1024 || path.length >= 64) throw Error('size');
      const nested = title ? [...path, title] : path;
      paths.set(element, nested);
      const key = JSON.stringify(nested);
      if (title && !known.has(key)) {
        const createdAt = timestamp(heading, 'add_date', now);
        preview.folders.push({ path: nested, createdAt, importOrder: ++order, modifiedAt: timestamp(heading, 'last_modified', createdAt),
          toolbar: !path.length && heading.getAttribute('personal_toolbar_folder')?.toLowerCase() === 'true' });
        known.add(key);
      }
      heading = undefined;
    } else if (parent) {
      heading = undefined;
      entries++;
      let url: URL;
      try { url = new URL(element.getAttribute('href') || ''); }
      catch { preview.skipped++; continue; }
      const key = JSON.stringify([path, url.href]);
      const title = element.textContent?.trim() || url.href;
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || seen.has(key) ||
          url.href.length > 32768 || title.length > 4096) {
        preview.skipped++;
        continue;
      }
      seen.add(key);
      preview.items.push({ url: url.href, title, path, importOrder: ++order, createdAt: timestamp(element, 'add_date', now) });
    }
  }
  if (!entries && !preview.folders.length) throw Error('format');
  if (preview.items.length + preview.folders.length > 50000 || JSON.stringify(preview).length > 32 * 1024 * 1024) {
    throw Error('size');
  }
  return preview;
}

function escapeText(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll("'", '&#39;').replace(/[\r\n]+/g, ' ');
}

interface Folder {
  info?: WorkspaceBookmarkFolder;
  children: Map<string, Folder>;
  links: WorkspaceBookmark[];
}

export function bookmarkHtml(items: readonly WorkspaceBookmark[], folders: readonly WorkspaceBookmarkFolder[]) {
  const root: Folder = { children: new Map(), links: [] };
  function ensure(path: readonly string[]) {
    let node = root;
    for (const name of path) {
      if (!node.children.has(name)) node.children.set(name, { children: new Map(), links: [] });
      node = node.children.get(name)!;
    }
    return node;
  }
  for (const folder of folders) ensure(folder.path).info = folder;
  for (const item of items) ensure(pathOf(item)).links.push(item);
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- Generated bookmark archive -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
  ];
  const seconds = (value = Date.now()) => Math.floor(value / 1000);
  function emit(node: Folder, indent: string) {
    lines.push(indent + '<DL><p>');
    const inner = indent + '    ';
    const children = [...node.children].map(([name, folder]) => ({ name, folder, importOrder: folder.info?.importOrder }));
    const entries = [...children, ...node.links].sort((a, b) => (a.importOrder ?? 0) - (b.importOrder ?? 0));
    for (const entry of entries) {
      if ('url' in entry) {
        const url = new URL(entry.url);
        if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Error('Invalid bookmark');
        lines.push(inner + '<DT><A HREF="' + escapeText(url.href) + '" ADD_DATE="' + seconds(entry.createdAt) + '">' +
          escapeText(entry.title) + '</A>');
        continue;
      }
      const { name, folder } = entry;
      const flags = folder.info?.toolbar ? ' PERSONAL_TOOLBAR_FOLDER="true"' : '';
      lines.push(inner + '<DT><H3 ADD_DATE="' + seconds(folder.info?.createdAt) + '" LAST_MODIFIED="' +
        seconds(folder.info?.modifiedAt) + '"' + flags + '>' + escapeText(name) + '</H3>');
      emit(folder, inner);
    }
    lines.push(indent + '</DL><p>');
  }
  emit(root, '');
  return lines.join('\r\n') + '\r\n';
}
