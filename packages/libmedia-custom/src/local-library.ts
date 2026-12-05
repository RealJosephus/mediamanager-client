import { companionAudioFiles, type AssociatedAudioFile } from './companion-audio.ts';

const video = /\.(?:mp4|m4v|mov|mkv|webm|avi|flv|m2?ts|ts|mpg|mpeg|vob|ogv)$/i;
const audio = /\.(?:mka|flac|dts|truehd|ac3|eac3|wav|mp3|m4a|aac|ogg|opus|alac|aiff?)$/i;
const sidecar = /\.(?:mka|flac|dts)$/i;

/** Match the most specific video basename in the directory actually granted by the file picker. */
export function groupLocalMedia(files: readonly File[], directorySelection: boolean) {
  const media = files.filter(file => !directorySelection || video.test(file.name) || audio.test(file.name)
    || /^(audio|video)\//.test(file.type));
  const titles = media.map(file => ({ file, companions: [] as AssociatedAudioFile<File>[] }));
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
    for (const { file } of items.filter(item => sidecar.test(item.file.name))) {
      const basename = stem(file);
      const matches = videos.filter(item => basename === stem(item.file) || basename.startsWith(stem(item.file) + '.'));
      const longest = matches.reduce((max, title) => Math.max(max, stem(title.file).length), 0);
      for (const title of matches.filter(item => stem(item.file).length === longest)) {
        title.companions.push({ directoryKey, pathKey: file.webkitRelativePath, input: file });
        attached.add(file);
      }
    }
    for (const title of videos) title.companions = companionAudioFiles(directoryKey, title.companions);
  }
  return titles.filter(title => !attached.has(title.file));
}
