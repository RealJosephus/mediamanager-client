import type { SourceSpatialVideo } from '@mediamanager/plugin-sdk';

export const screens = [{ value: 'flat', label: 'vr:flat' }, { value: 'cylinder', label: 'vr:curved' },
  { value: '180', label: 'vr:panorama180' }, { value: '360', label: 'vr:panorama360' }, { value: 'fisheye', label: 'vr:fisheye' },
  { value: 'cubemap', label: 'vr:cubemap' }, { value: 'cubemap-1x6', label: 'vr:verticalCubemap' },
  { value: 'eac', label: 'vr:equiAngularCubemap' }] as const;
export const packings = [{ value: 'mono', label: 'vr:mono' }, { value: 'full-sbs', label: 'vr:fullSideBySide' },
  { value: 'half-sbs', label: 'vr:halfSideBySide' }, { value: 'full-tab', label: 'vr:fullTopBottom' },
  { value: 'half-tab', label: 'vr:halfTopBottom' }] as const;
export type Screen = typeof screens[number]['value'];
export type Packing = typeof packings[number]['value'];
export const lensFields = { equidistant: 220, mkx200: 200, mkx22: 220, vrca220: 220, rf52: 190 } as const;
export type LensModel = keyof typeof lensFields;
export interface SavedHeadsetLayout {
  projection: Screen; packing: Packing; swapEyes: boolean; lensDegrees?: number; lensModel?: LensModel; convergenceDegrees: number;
}

type Axis = 'sbs' | 'tab';
type Scale = 'half' | 'full';
interface StereoTag { axis: Axis; scale?: Scale; reversed?: boolean }
const cinemaAspects = [4 / 3, 1.5, 16 / 9, 1.85, 2.39];
const eyeAspects: Record<Screen, number[]> = { flat: cinemaAspects, cylinder: cinemaAspects,
  '180': [1], '360': [2], fisheye: [1], cubemap: [1.5], 'cubemap-1x6': [1 / 6], eac: [1.5] };
const stereoModes = new Map<string, Axis>([['sbs2l', 'sbs'], ['sbs2r', 'sbs'], ['ab2l', 'tab'], ['ab2r', 'tab']]);
const projections = new Map<string, Screen>([['rectilinear', 'flat'], ['equirectangular', '360'], ['half-equirectangular', '180'],
  ['fisheye', 'fisheye'], ['cubemap', 'cubemap']]);

// Only an unambiguous lens name selects a calibrated curve. A field alone
// cannot distinguish iZugar and DZO cameras that both capture 220 degrees.
export function circularLensModel(title: string): LensModel | undefined {
  const known = new Set<LensModel>();
  for (const token of title.toLowerCase().split(/[^a-z0-9]+/)) {
    if (token === 'mkx220' || token === 'mkx22') known.add('mkx22');
    else if (token === 'mkx200' || token === 'rf52' || token === 'vrca220') known.add(token);
  }
  const model = known.size === 1 ? known.values().next().value : undefined;
  return model && dualLens(title) === lensFields[model] ? model : undefined;
}

const dualLensFields = new Map([
  ['f180', 180], ['180f', 180], ['fisheye190', 190], ['rf52', 190],
  ['mkx200', 200], ['mkx22', 220], ['mkx220', 220], ['vrca220', 220],
]);
function dualLens(title: string) {
  const fields = new Set<number>();
  for (const token of title.toLowerCase().split(/[^a-z0-9]+/)) {
    const degrees = dualLensFields.get(token);
    if (degrees) fields.add(degrees);
  }
  return fields.size === 1 ? fields.values().next().value : fields.size > 1 ? null : undefined;
}

export function circularLensDegrees(title: string): number | undefined {
  const pair = dualLens(title);
  if (pair !== undefined) return pair ?? undefined;
  const hint = /(?:^|[^a-z0-9])fisheye(?:[\s_.-]*(\d{3})(?:deg|°)?)?(?=$|[^a-z0-9])/i.exec(title);
  if (!hint) return undefined;
  const degrees = Number(hint[1] ?? 180);
  return degrees >= 180 && degrees <= 220 ? degrees : undefined;
}

function stereoTags(name: string) {
  const tags = name.matchAll(/(?:^|[^a-z0-9])(?:(h(?:alf)?|f(?:ull)?)[\s_.-]*)?(sbs|side[\s_.-]*by[\s_.-]*side|tab|ou|over[\s_.-]*under|top[\s_.-]*bottom|lr|rl|tb|bt|3dh|3dv)(f)?(?=$|[^a-z0-9])/g);
  const hints: StereoTag[] = [];
  for (const tag of tags) {
    const token = tag[2]!;
    const axis = token.startsWith('s') || ['lr', 'rl', '3dh'].includes(token) ? 'sbs' : 'tab';
    const scale = tag[1]?.startsWith('h') ? 'half' : tag[1] || tag[3] ? 'full' : undefined;
    const reversed = ['rl', 'bt'].includes(token) ? true : ['lr', 'tb'].includes(token) ? false : undefined;
    hints.push({ axis, scale, reversed });
  }
  return hints;
}

export function allowsDepthFromSource(name: string, packing?: SourceSpatialVideo['packing']) {
  return !packing && dualLens(name) === undefined && !stereoTags(name.toLowerCase()).length &&
    !/(?:^|[^a-z0-9])(?:3df?|mvc|mv[_. -]?hevc)(?=$|[^a-z0-9])/i.test(name) && detectHeadsetLayout(name).projection === 'flat';
}

function scaleFromAspect(axis: Axis, screen: Screen | null, aspect?: number): Scale | undefined {
  if (!screen || !aspect || !Number.isFinite(aspect) || aspect <= 0) return;
  // Only infer a squeeze when one interpretation matches the shape of an undistorted eye.
  const matches = (ratio: number) => eyeAspects[screen].some(shape => Math.abs(ratio / shape - 1) <= 0.04);
  const full = matches(axis === 'sbs' ? aspect / 2 : aspect * 2), half = matches(aspect);
  return full === half ? undefined : full ? 'full' : 'half';
}

/** Container metadata determines the axis and eye order. Explicit packing overrides the decoded display aspect. */
export function detectHeadsetLayout(title: string, stereoMode?: string | null, projectionMode?: string | null,
  saved?: SavedHeadsetLayout, aspect?: number, sourcePacking?: SourceSpatialVideo['packing']): { projection: Screen | null; packing: Packing | null; swapEyes: boolean } {
  // Library titles need not have an extension. A final ".VR180" or ".HSBS" is still a tag.
  const name = title.toLowerCase();
  const pair = dualLens(title);
  const panorama = [...name.matchAll(/(?:^|[^a-z0-9])(?:vr[\s_.-]*(180|360)|(180|360)(?:vr|deg|°|[x×]180))(?=$|[^a-z0-9])/g)]
    .map(tag => tag[1] ?? tag[2]);
  if (!panorama.length) {
    for (const tag of name.matchAll(/[\s_.-](180|360)(?=$|[\s_.-])/g)) panorama.push(tag[1]);
  }
  const taggedProjection = panorama.length && panorama.every(value => value === panorama[0]) ? panorama[0] as '180' | '360' : 'flat';
  let projection: Screen | null = panorama.length ? taggedProjection : saved?.projection ?? 'flat';
  if (projectionMode) projection = projections.get(projectionMode) ?? null;
  else if (pair === null) projection = null;
  else if (circularLensDegrees(title)) projection = 'fisheye';
  else if (/(?:^|[^a-z0-9])(?:c|cubemap[\s_.-]*)1[x×]6(?=$|[^a-z0-9])/.test(name)) projection = 'cubemap-1x6';
  else if (/(?:^|[^a-z0-9])(?:eac(?:360)?|360eac)(?=$|[^a-z0-9])/.test(name)) projection = 'eac';
  if (stereoMode && /^(?:mv-hevc|mvc)-(left-right|right-left)$/.test(stereoMode))
    return { projection, packing: 'full-sbs', swapEyes: stereoMode.endsWith('right-left') };
  const tagged = stereoModes.get(stereoMode ?? '');
  if (stereoMode && !tagged && stereoMode !== 'mono' && stereoMode !== 'no')
    return { projection, packing: null, swapEyes: false };
  const hints = stereoTags(name);
  const mono = /(?:^|[^a-z0-9])2d(?=$|[^a-z0-9])/.test(name);
  const stereo = /(?:^|[^a-z0-9])3d(f)?(?=$|[^a-z0-9])/.exec(name);
  if (!tagged && !hints.length && stereo) hints.push({ axis: 'sbs', scale: stereo[1] ? 'full' : undefined, reversed: false });
  if (!tagged && !hints.length && !mono && pair && projection === 'fisheye') hints.push({ axis: 'sbs' });
  if (!tagged && (sourcePacking === 'unknown' || sourcePacking === 'multiview'))
    return { projection, packing: null, swapEyes: false };
  const declared = sourcePacking && sourcePacking !== 'unknown' && sourcePacking !== 'multiview' ? sourcePacking : undefined;
  if (declared && (!tagged || declared.endsWith(tagged))) {
    const axis = declared.endsWith('sbs') ? 'sbs' : 'tab';
    const order = hints.find(hint => hint.axis === axis && hint.reversed !== undefined)?.reversed;
    return { projection, packing: declared, swapEyes: tagged ? stereoMode === 'sbs2r' || stereoMode === 'ab2r' : order ?? false };
  }
  const axes = new Set(hints.map(hint => hint.axis));
  if (!tagged && mono) return { projection, packing: axes.size ? null : 'mono', swapEyes: false };
  const axis = tagged ?? (axes.size === 1 ? hints[0]?.axis : undefined);
  if (!axis) {
    const packing = axes.size > 1 ? 'mono' : saved?.packing ?? 'mono';
    return { projection, packing, swapEyes: packing !== 'mono' && !!saved?.swapEyes };
  }
  const matching = hints.filter(hint => hint.axis === axis);
  const scales = new Set(matching.flatMap(hint => hint.scale ? [hint.scale] : []));
  const orders = new Set(matching.flatMap(hint => hint.reversed === undefined ? [] : [hint.reversed]));
  if (scales.size > 1 || (!tagged && orders.size > 1)) return { projection, packing: null, swapEyes: false };
  const savedScale = saved?.packing.endsWith(axis) ? saved.packing.startsWith('half') ? 'half' : 'full' : undefined;
  const scale = scales.values().next().value ?? scaleFromAspect(axis, projection, aspect) ?? savedScale ?? 'full';
  const packing: Packing = `${scale}-${axis}`;
  const swapEyes = tagged ? stereoMode === 'sbs2r' || stereoMode === 'ab2r' :
    orders.values().next().value ?? (saved?.packing === packing && saved.swapEyes);
  return { projection, packing, swapEyes };
}
