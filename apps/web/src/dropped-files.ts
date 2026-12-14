import { mediaOrder } from '@mediamanager/i18n/react';

// The drag data store is readable only during the drop event. Capture all
// top-level entries synchronously before traversing any of their directories.
export async function droppedFiles(data: DataTransfer, signal: AbortSignal) {
  const order = mediaOrder();
  signal.throwIfAborted();
  const entries = Array.from(data.items).filter(item => item.kind === 'file').map(item => item.webkitGetAsEntry?.());
  if (!entries.some(entry => entry?.isDirectory)) return { files: Array.from(data.files), directory: false };
  const originals = Array.from(data.files);
  const roots = new Set<string>(), files: File[] = [];
  async function visit(entry: FileSystemEntry, parent: string) {
    signal.throwIfAborted();
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      signal.throwIfAborted();
      if (parent) Object.defineProperty(file, 'webkitRelativePath', { value: parent + '/' + file.name });
      files.push(file);
      return;
    }
    if (!entry.isDirectory) throw Error('Unsupported file entry');
    let path = parent ? parent + '/' + entry.name : entry.name;
    if (!parent) {
      // Separate same-named folders dragged from different parent locations.
      for (let suffix = 2; roots.has(path); suffix++) path = entry.name + ' (' + suffix + ')';
      roots.add(path);
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const children: FileSystemEntry[] = [];
    for (;;) {
      signal.throwIfAborted();
      const page = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!page.length) break;
      children.push(...page);
    }
    children.sort((a, b) => order.compare(a.name, b.name));
    for (const child of children) await visit(child, path);
  }
  for (const [index, entry] of entries.entries()) {
    if (entry) await visit(entry, '');
    else if (originals[index]) files.push(originals[index]);
    else throw Error('Missing file entry');
  }
  return { files, directory: true };
}
