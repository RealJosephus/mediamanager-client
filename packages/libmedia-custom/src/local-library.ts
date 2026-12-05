import { companionAudioFiles, type AssociatedAudioFile } from './companion-audio.ts';

const video = /\.(?:mp4|m4v|mov|mkv|webm|avi|flv|m2?ts|ts|mpg|mpeg|vob|ogv)$/i;
const audio = /\.(?:mka|flac|dts|truehd|ac3|eac3|wav|mp3|m4a|aac|ogg|opus|alac|aiff?)$/i;
const sidecar = /\.(?:mka|flac|dts)$/i;
const caption = /\.(?:vtt|srt|ass|ssa)$/i;
export interface LocalCaption { input: File; language: string; label: string }

/** Match the most specific video basename in the directory actually granted by the file picker. */
export function groupLocalMedia(files: readonly File[], directorySelection: boolean) {
  const media = files.filter(file => !directorySelection || video.test(file.name) || audio.test(file.name) || caption.test(file.name)
    || /^(audio|video)\//.test(file.type));
  const titles = media.map(file => ({ file, companions: [] as AssociatedAudioFile<File>[], captions: [] as LocalCaption[] }));
  if (!directorySelection) return titles;
  const directories = new Map<string, typeof titles>();
  const attached = new Set<File>();
  for (const title of titles) {
    const path = title.file.webkitRelativePath;
    const split = path.lastIndexOf('/');
    if (split < 1) continue;
    const key = path.slice(0, split);
    const items = directories.get(key);
    if (items) items.push(title); else directories.set(key, [title]);
  }
  const stem = (file: File) => file.name.replace(/\.[^.]+$/, '').normalize('NFC').toLowerCase();
  for (const [directoryKey, items] of directories) {
    const videos = items.filter(item => video.test(item.file.name) || item.file.type.startsWith('video/'));
    const byName = new Map<string, typeof titles>();
    for (const title of videos) {
      const key = stem(title.file);
      const versions = byName.get(key);
      if (versions) versions.push(title); else byName.set(key, [title]);
    }
    const seen = new Set<string>();
    for (const { file } of items.filter(item => sidecar.test(item.file.name) || caption.test(item.file.name))) {
      const basename = stem(file);
      let key = basename;
      while (!byName.has(key) && key.includes('.')) key = key.slice(0, key.lastIndexOf('.'));
      const matches = byName.get(key);
      if (!matches) continue;
      attached.add(file);
      if (seen.has(file.webkitRelativePath)) continue;
      seen.add(file.webkitRelativePath);
      for (const title of matches) {
        if (caption.test(file.name)) {
          const suffix = basename.slice(key.length + 1).split('.');
          const tag = suffix.find(part => /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(part) && !['sdh', 'cc'].includes(part));
          title.captions.push({ input: file, language: tag || 'und', label: file.name });
        } else title.companions.push({ directoryKey, pathKey: file.webkitRelativePath, input: file });
      }
    }
    for (const title of videos) title.companions = companionAudioFiles(directoryKey, title.companions);
  }
  return titles.filter(title => !attached.has(title.file) && !caption.test(title.file.name));
}
