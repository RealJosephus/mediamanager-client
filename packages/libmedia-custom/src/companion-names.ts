export const companionStem = (name: string) => name.replace(/\.[^.]+$/, '').normalize('NFC').toLowerCase();

export function companionOwner(basename: string, videos: { has(key: string): boolean }) {
  let key = basename;
  while (!videos.has(key) && key.includes('.')) key = key.slice(0, key.lastIndexOf('.'));
  return key;
}
