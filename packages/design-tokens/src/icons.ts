export interface IconGeometry {
  readonly viewBox: '0 0 24 24';
  readonly paths: readonly string[];
  readonly filled?: boolean;
  readonly rtlMirror?: boolean;
}

function line(...paths: string[]): IconGeometry { return { viewBox: '0 0 24 24', paths }; }
function solid(path: string): IconGeometry { return { ...line(path), filled: true }; }
function directional(path: string): IconGeometry { return { ...line(path), rtlMirror: true }; }

const back = directional('M20 12H4m7-7-7 7 7 7');
const forward = directional('M4 12h16m-7-7 7 7-7 7');
const external = directional('M14 4h6v6m0-6L10 14m0-9H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5');
const bookmark = 'M5 5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16l-7-4.5L5 21Z';

export const icons = {
  home: line('m3 10 9-7 9 7v9a2 2 0 0 1-2 2h-4v-7H9v7H5a2 2 0 0 1-2-2Z'),
  back, forward, external, 'arrow-left': back, 'arrow-right': forward, 'external-link': external,
  'chevron-left': directional('m15 5-7 7 7 7'), 'chevron-right': directional('m9 5 7 7-7 7'),
  'panel-left': directional('M3 4h18v16H3ZM9 4v16'), 'panel-right': directional('M3 4h18v16H3ZM15 4v16'),
  reply: directional('m10 5-7 6 7 6v-4q7 0 11 6-1-11-11-10Z'),
  'list-tree': directional('M4 3v15h5M4 7h5m3-2h8v4h-8Zm0 11h8v4h-8Z'),
  search: line('M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 5 5'),
  reload: line('M20 9a8.5 8.5 0 1 0 0 6M20 4v5h-5'),
  stop: line('M5 5h14v14H5Z'),
  close: line('m6 6 12 12M18 6 6 18'),
  minus: line('M4 12h16'),
  plus: line('M4 12h16M12 4v16'),
  tabs: line('M7 7h14v14H7ZM3 17V3h14'),
  bookmark: line(bookmark), 'bookmark-filled': solid(bookmark),
  history: line('M3 5v5h5m-5 0a9 9 0 1 1 1 7m8-10v5l3 2'),
  download: line('M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4'),
  find: line('M6 4h12M6 8h6m-6 4h3m-3 4h2M19 15a4 4 0 1 1-8 0 4 4 0 1 1 8 0Zm-1 3 3 3'),
  shield: line('m12 2 8 3v6q0 7-8 11-8-4-8-11V5Z', 'm8 11 3 3 5-5'),
  'shield-off': line('M3 3l18 18M4 6v5q0 7 8 11l4-3m3-4 1-4V5l-8-3-4 2'),
  script: line('m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16'),
  desktop: line('M3 4h18v12H3Zm9 12v4m-5 0h10'),
  mobile: line('M6 4q0-2 2-2h8q2 0 2 2v16q0 2-2 2H8q-2 0-2-2ZM11 18h2'),
  theater: line('M2 5h20v14H2ZM6 9h12v6H6Z'),
  shader: line('m10 5 2.5 6.5L19 14l-6.5 2.5L10 23l-2.5-6.5L1 14l6.5-2.5ZM19 2v6m-3-3h6'),
  'vr-headset': line('M5 6h14q3 0 3 3v7q0 2-2 2h-4l-3-3h-2l-3 3H4q-2 0-2-2V9q0-3 3-3Z', 'M6 12h2m8 0h2'),
  people: line('M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM2 21q0-6 8-6t8 6M17 4a4 4 0 0 1 0 8m2 3q3 1 3 6'),
  user: line('M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21q0-6 8-6t8 6'),
  incognito: line('M3 11h18M6 11l2-7 4 1 4-1 2 7M10 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0Zm4 0a3 3 0 1 0 6 0 3 3 0 1 0-6 0Zm-4-1h4'),
  trash: line('M4 6h16M9 6V3h6v3m-9 0 1 15h10l1-15m-8 4v7m4-7v7'),
  settings: line('m10 2 4 0 1 3 2 1 3-.5 2 3.5-2.2 2v2l2.2 2-2 3.5-3-.5-2 1-1 3h-4l-1-3-2-1-3 .5L2 15l2.2-2v-2L2 9l2-3.5L7 6l2-1Z', 'M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0Z'),
  more: solid('M6 12a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 1 1 3.4 0Zm7.7 0a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 1 1 3.4 0Zm7.7 0a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 1 1 3.4 0Z'),
  lock: line('M5 10h14v11H5ZM8 10V7a4 4 0 1 1 8 0v3m-4 4v3'),
  unlock: line('M5 10h14v11H5ZM8 10V7a4 4 0 1 1 8 0m-4 7v3'),
  warning: line('m12 3 10 17H2ZM12 9v4m0 3v.2'),
  play: solid('M6 4a1 1 0 0 1 1.5-.86l13 8a1 1 0 0 1 0 1.72l-13 8A1 1 0 0 1 6 20Z'),
  pause: solid('M5 4h5v16H5Zm9 0h5v16h-5Z'),
  previous: solid('M4 4h3v16H4Zm16 0L8 12l12 8Z'),
  next: solid('M17 4h3v16h-3ZM4 4l12 8-12 8Z'),
  'book-open': line('M2 5q5-2 10 1 5-3 10-1v14q-5-2-10 1-5-3-10-1Zm10 1v14'),
  copy: line('M8 8h13v13H8ZM3 16V3h13'),
  folder: line('M3 5h6l2 2h10v12H3ZM3 10h18'),
  filter: line('M3 5h18l-7 8v6l-4 2v-8Z'),
  expand: line('M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5'),
  shrink: line('M3 8h5V3m8 0v5h5M8 21v-5H3m18 0h-5v5'),
  check: line('m5 12 4 4 10-10'),
  down: line('m6 9 6 6 6-6'),
  film: line('M3 5h18v14H3zM7 5v14M17 5v14M3 9h4m-4 6h4m10-6h4m-4 6h4'),
  menu: line('M3 6h18M3 12h18M3 18h18'),
  pin: line('M8 3h8v2l-1 2v4l4 4H5l4-4V7L8 5Zm4 12v6'),
  library: line('M4 4v16M9 4v16m5-15 6 14'),
  volume: line('M3 9h4l5-4v14l-5-4H3Zm13 0q3 3 0 6m3-9q6 6 0 12'),
  mute: line('M3 9h4l5-4v14l-5-4H3Zm13 0 6 6m0-6-6 6'),
  comments: line('M3 4h18v13H9l-5 4v-4H3ZM7 9h6m3 0h1M7 12.5h2m3 0h5'),
  quality: line('M3 5h18v14H3Zm4 4v6m4-6v6m-4-3h4m3-3v6h1a3 3 0 0 0 0-6Z'),
  subtitles: line('M2 5h20v14H2ZM5 11h3m3 0h8M5 15h8m3 0h3'),
  music: line('M9 17V6l11-3v12M9 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM20 15a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z'),
  heart: line('M12 21 4 13C-2 7 6 0 12 6c6-6 14 1 8 7Z'),
} satisfies Record<string, IconGeometry>;

export type IconName = keyof typeof icons;

export function isIconName(name: unknown): name is IconName {
  return typeof name === 'string' && Object.hasOwn(icons, name);
}
