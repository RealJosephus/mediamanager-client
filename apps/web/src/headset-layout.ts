export const screens = [{ value: 'flat', label: 'vr:flat' }, { value: 'cylinder', label: 'vr:curved' },
  { value: '180', label: 'vr:panorama180' }, { value: '360', label: 'vr:panorama360' }, { value: 'fisheye', label: 'vr:fisheye' },
  { value: 'cubemap', label: 'vr:cubemap' }, { value: 'eac', label: 'vr:equiAngularCubemap' }] as const;
export const packings = [{ value: 'mono', label: 'vr:mono' }, { value: 'full-sbs', label: 'vr:fullSideBySide' },
  { value: 'half-sbs', label: 'vr:halfSideBySide' }, { value: 'full-tab', label: 'vr:fullTopBottom' },
  { value: 'half-tab', label: 'vr:halfTopBottom' }] as const;
export type Screen = typeof screens[number]['value'];
export type Packing = typeof packings[number]['value'];
export interface SavedHeadsetLayout {
  projection: Screen; packing: Packing; swapEyes: boolean; lensDegrees?: number; convergenceDegrees: number;
}

type Axis = 'sbs' | 'tab';
const stereoModes = new Map<string, Axis>([['sbs2l', 'sbs'], ['sbs2r', 'sbs'], ['ab2l', 'tab'], ['ab2r', 'tab']]);
const projections = new Map<string, Screen>([['rectilinear', 'flat'], ['equirectangular', '360'], ['half-equirectangular', '180'],
  ['fisheye', 'fisheye'], ['cubemap', 'cubemap']]);

export function circularLensDegrees(title: string): number | undefined {
  const hint = /(?:^|[^a-z0-9])fisheye(?:[\s_.-]*(\d{3})(?:deg|°)?)?(?=$|[^a-z0-9])/i.exec(title);
  if (!hint) return undefined;
  const degrees = Number(hint[1] ?? 180);
  return degrees >= 180 && degrees <= 220 ? degrees : undefined;
}

/** Container metadata determines the axis and eye order. File tags can describe anamorphic packing. */
export function detectHeadsetLayout(title: string, stereoMode?: string | null, projectionMode?: string | null, saved?: SavedHeadsetLayout): {
  projection: Screen | null; packing: Packing | null; swapEyes: boolean;
} {
  const name = title.toLowerCase().replace(/\.[a-z0-9]+$/, '');
  const tags = name.matchAll(/(?:^|[^a-z0-9])(?:(h(?:alf)?|f(?:ull)?)[\s_.-]*)?(sbs|side[\s_.-]*by[\s_.-]*side|tab|ou|over[\s_.-]*under|top[\s_.-]*bottom)(?=$|[^a-z0-9])/g);
  const hints = new Map<Axis, 'full' | 'half'>();
  for (const tag of tags) {
    const axis = tag[2]!.startsWith('s') ? 'sbs' : 'tab';
    hints.set(axis, tag[1]?.startsWith('h') ? 'half' : 'full');
  }
  const panorama = [...name.matchAll(/(?:^|[^a-z0-9])(?:vr[\s_.-]*(180|360)|(180|360)(?:vr|deg|°))(?=$|[^a-z0-9])/g)]
    .map(tag => tag[1] ?? tag[2]);
  const taggedProjection = panorama.length && panorama.every(value => value === panorama[0]) ? panorama[0] as '180' | '360' : 'flat';
  let projection: Screen | null = panorama.length ? taggedProjection : saved?.projection ?? 'flat';
  if (projectionMode) projection = projections.get(projectionMode) ?? null;
  else if (circularLensDegrees(name)) projection = 'fisheye';
  else if (/(?:^|[^a-z0-9])eac(?=$|[^a-z0-9])/.test(name)) projection = 'eac';
  if (stereoMode === 'mv-hevc-left-right' || stereoMode === 'mv-hevc-right-left')
    return { projection, packing: 'full-sbs', swapEyes: stereoMode === 'mv-hevc-right-left' };
  const tagged = stereoModes.get(stereoMode ?? '');
  const axis = tagged ?? (hints.size === 1 ? hints.keys().next().value : undefined);
  let packing: Packing | null = hints.size > 1 ? 'mono' : saved?.packing ?? 'mono';
  if (stereoMode && !tagged && stereoMode !== 'mono' && stereoMode !== 'no') packing = null;
  else if (axis) packing = `${hints.get(axis) ?? 'full'}-${axis}`;
  const swapEyes = tagged ? stereoMode === 'sbs2r' || stereoMode === 'ab2r'
    : !!saved?.swapEyes && packing !== 'mono' && packing === saved.packing;
  return { projection, packing, swapEyes };
}
