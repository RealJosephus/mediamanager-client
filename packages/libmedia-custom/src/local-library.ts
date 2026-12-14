import { companionAudioFiles, type AssociatedAudioFile } from './companion-audio.ts';
import { companionOwner, companionStem } from '../../plugin-sdk/src/companion-names.ts';
export { readVobSubTracks, maxVobSubBytes } from './vobsub-index.ts';

const video = /\.(?:mp4|m4v|mov|mkv|webm|avi|flv|m2?ts|ts|mpg|mpeg|vob|ogv)$/i;
const audio = /\.(?:mka|flac|dts|truehd|ac3|eac3|wav|mp3|m4[ab]|aac|oga|ogg|opus|alac|aiff?)$/i;
const sidecar = /\.(?:mka|flac|dts)$/i;
const caption = /\.(?:vtt|srt|ass|ssa|sup|mks|idx|sub)$/i;
const xml = /\.xml$/i;
export function localAudio(file: File) {
  return audio.test(file.name) || !video.test(file.name) && file.type.startsWith('audio/');
}
export function localPhoto(file: File) {
  return /\.(?:jpe?g|jfif|png|gif|webp|avif|bmp|heic|heif|tiff?)$/i.test(file.name)
    || /^image\/(?:jpeg|png|gif|webp|avif|bmp|heic|heif|tiff)$/i.test(file.type);
}
export interface LocalCaption { input: File; language: string; label: string; vobSubData?: File }

const stem = (file: File) => companionStem(file.name);

function vobSubPairs(items: readonly { file: File }[], directorySelection: boolean) {
  const groups = new Map<string, { index?: File; data?: File; ambiguous?: boolean }>();
  for (const { file } of items) {
    if (!/\.(?:idx|sub)$/i.test(file.name)) continue;
    const key = stem(file), part = /\.idx$/i.test(file.name) ? 'index' : 'data';
    let pair = groups.get(key);
    if (!pair) groups.set(key, pair = {});
    const other = pair[part];
    if (other && file !== other && !(directorySelection && file.webkitRelativePath === other.webkitRelativePath)) pair.ambiguous = true;
    pair[part] ??= file;
  }
  const result = new Map<File, File>();
  for (const { index, data, ambiguous } of groups.values()) if (index && data && !ambiguous) result.set(index, data);
  return result;
}

/** Match sidecars by the most specific video basename. Audio requires a known directory. */
export function groupLocalMedia(files: readonly File[], directorySelection: boolean) {
  const media = files.filter(file => !localPhoto(file) && (!directorySelection || video.test(file.name) || audio.test(file.name) || caption.test(file.name) || xml.test(file.name)
    || /^(audio|video)\//.test(file.type)));
  const titles = media.map(file => ({ file, companions: [] as AssociatedAudioFile<File>[], captions: [] as LocalCaption[], commentFiles: [] as File[] }));
  const directories = new Map<string, typeof titles>();
  const attached = new Set<File>();
  for (const title of titles) {
    const path = title.file.webkitRelativePath || '';
    const split = path.lastIndexOf('/');
    if (directorySelection && split < 1) continue;
    const key = directorySelection ? path.slice(0, split) : '';
    const items = directories.get(key);
    if (items) items.push(title); else directories.set(key, [title]);
  }
  for (const [directoryKey, items] of directories) {
    const pairs = vobSubPairs(items, directorySelection);
    const videos = items.filter(({ file }) => !caption.test(file.name) && !xml.test(file.name) && (video.test(file.name) || file.type.startsWith('video/')));
    const byName = new Map<string, typeof titles>();
    for (const title of videos) {
      const key = stem(title.file);
      const versions = byName.get(key);
      if (versions) versions.push(title); else byName.set(key, [title]);
    }
    const seen = new Set<string | File>();
    for (const { file } of items) {
      if (/\.sub$/i.test(file.name) || (/\.idx$/i.test(file.name) && !pairs.has(file))) continue;
      const isCaption = caption.test(file.name);
      const isXml = xml.test(file.name);
      if (!isCaption && !isXml && !(directorySelection && sidecar.test(file.name))) continue;
      const basename = stem(file);
      const key = companionOwner(basename, byName);
      const matches = byName.get(key);
      // Individually picked files expose no parent path to disambiguate equally named videos.
      if (!matches || (!directorySelection && matches.length !== 1)) continue;
      attached.add(file);
      const identity = directorySelection ? file.webkitRelativePath : file;
      if (seen.has(identity)) continue;
      seen.add(identity);
      for (const title of matches) {
        if (isXml) title.commentFiles.push(file);
        else if (isCaption) {
          const suffix = basename.slice(key.length + 1).split('.');
          const tag = suffix.find(part => /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(part) && !['sdh', 'cc'].includes(part));
          title.captions.push({ input: file, language: tag || 'und', label: file.name, vobSubData: pairs.get(file) });
        } else title.companions.push({ directoryKey, pathKey: file.webkitRelativePath, input: file });
      }
    }
    for (const title of videos) title.companions = companionAudioFiles(directoryKey, title.companions);
  }
  return titles.filter(title => !attached.has(title.file) && !caption.test(title.file.name) && !xml.test(title.file.name));
}
