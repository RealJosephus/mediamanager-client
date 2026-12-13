export * from './icons.ts';
export * from './layout.ts';

export type ThemePolarity = 'dark' | 'light' | 'sepia';

export interface TypographySpec {
  readonly fontFamily: string;
  readonly fontSizePx: number;
  readonly fontWeight: 400 | 500 | 600;
  readonly lineHeight: number;
  readonly letterSpacing: string;
  readonly tabularNums?: boolean;
}

const SANS_DISPLAY_STACK =
  "'SF Pro Display', 'Inter', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'HarmonyOS Sans SC', 'Noto Sans CJK SC', system-ui, sans-serif";
const SANS_TEXT_STACK =
  "'SF Pro Text', 'Inter', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'HarmonyOS Sans SC', 'Noto Sans CJK SC', system-ui, sans-serif";
const SANS_NUMERIC_STACK =
  "'SF Pro Text', 'Inter', -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
const SANS_PIN_STACK =
  "'SF Pro Display', 'Inter', -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
const EDITORIAL_SERIF_STACK =
  "'New York', 'Newsreader', 'Source Serif 4', 'Songti SC', 'STSong', 'Noto Serif CJK SC', Georgia, serif";
const READER_SERIF_STACK =
  "'Source Serif 4', 'New York', 'Songti SC', 'STSong', 'Noto Serif CJK SC', Georgia, serif";
const LYRICS_STACK =
  "'SF Pro Display', 'Inter', -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif";
const TV_DISPLAY_STACK = "'SF Pro Display', 'Inter', -apple-system, 'PingFang SC', sans-serif";
const TV_TEXT_STACK = "'SF Pro Text', 'Inter', -apple-system, 'PingFang SC', sans-serif";

export const colors = {
  primary: '#FFFFFF',
  onPrimary: '#0A0A0A',
  primaryHover: '#E5E5EA',
  secondary: '#1D1D1F',
  onSecondary: '#FFFFFF',
  secondaryHover: '#333336',
  tertiary: '#EBEBED',
  onTertiary: '#1D1D1F',
  tertiaryHover: '#DFDFE3',
  neutral: '#242426',
  error: '#FCA5A5',
  errorContainer: '#291416',
  dangerSolid: '#C92A2A',
  onDangerSolid: '#FFFFFF',
  brand: { ink: '#F5F5F5', frame: '#141414' },
  dark: {
    canvas: '#0A0A0A',
    stageSurface: '#121212',
    videoVoid: '#000000',
    cardElevated: '#1A1A1C',
    surfaceHover: '#242426',
    surfaceModal: '#141416',
    glassControl: '#FFFFFF24',
    osdScrim: '#0A0A0AD9',
    ink: '#F5F5F7',
    inkOsd: '#E5E5EA',
    inkSecondary: '#A1A1A6',
    inkMuted: '#7C7C80',
    hairline: '#262628',
    outlineSubtle: '#FFFFFF40',
  },
  light: {
    canvas: '#F5F5F7',
    surface1: '#FFFFFF',
    surface2: '#EBEBED',
    surface3: '#DFDFE3',
    ink: '#1D1D1F',
    inkSecondary: '#515154',
    inkMuted: '#636366',
    hairline: '#E5E5EA',
    borderStrong: '#C7C7CC',
  },
  sepia: {
    canvas: '#ECE8DF',
    surface1: '#F6F4EE',
    ink: '#1C1B1A',
    inkSecondary: '#575551',
    hairline: '#DFDCD3',
  },
  status: {
    okFgDark: '#6EE7B7',
    okBgDark: '#0F241D',
    warnFgDark: '#FCD34D',
    warnBgDark: '#261F0E',
    okFgLight: '#166534',
    okBgLight: '#DCFCE7',
    warnFgLight: '#92400E',
    warnBgLight: '#FEF3C7',
    errFgLight: '#991B1B',
    errBgLight: '#FEE2E2',
  },
} as const;

export const typography = {
  heroDisplay: { fontFamily: SANS_DISPLAY_STACK, fontSizePx: 56, fontWeight: 600, lineHeight: 1.07, letterSpacing: '-0.028em' },
  detailDisplay: { fontFamily: SANS_DISPLAY_STACK, fontSizePx: 40, fontWeight: 600, lineHeight: 1.1, letterSpacing: '-0.022em' },
  editorialSerif: { fontFamily: EDITORIAL_SERIF_STACK, fontSizePx: 32, fontWeight: 400, lineHeight: 1.32, letterSpacing: '-0.01em' },
  railHeading: { fontFamily: SANS_DISPLAY_STACK, fontSizePx: 21, fontWeight: 600, lineHeight: 1.24, letterSpacing: '-0.012em' },
  sectionHeading: { fontFamily: SANS_TEXT_STACK, fontSizePx: 17, fontWeight: 600, lineHeight: 1.35, letterSpacing: '-0.01em' },
  leadAiry: { fontFamily: SANS_TEXT_STACK, fontSizePx: 17, fontWeight: 400, lineHeight: 1.58, letterSpacing: '-0.008em' },
  bodyMd: { fontFamily: SANS_TEXT_STACK, fontSizePx: 15, fontWeight: 400, lineHeight: 1.55, letterSpacing: '-0.005em' },
  cardTitle: { fontFamily: SANS_TEXT_STACK, fontSizePx: 15, fontWeight: 500, lineHeight: 1.32, letterSpacing: '-0.008em' },
  buttonLabel: { fontFamily: SANS_TEXT_STACK, fontSizePx: 15, fontWeight: 600, lineHeight: 1.15, letterSpacing: '-0.005em' },
  navLink: { fontFamily: SANS_TEXT_STACK, fontSizePx: 13, fontWeight: 500, lineHeight: 1.2, letterSpacing: '-0.005em' },
  caption: { fontFamily: SANS_TEXT_STACK, fontSizePx: 13, fontWeight: 400, lineHeight: 1.4, letterSpacing: '-0.005em', tabularNums: true },
  microSpec: { fontFamily: SANS_NUMERIC_STACK, fontSizePx: 11, fontWeight: 600, lineHeight: 1.1, letterSpacing: '0.04em', tabularNums: true },
  timecode: { fontFamily: SANS_NUMERIC_STACK, fontSizePx: 13, fontWeight: 500, lineHeight: 1.2, letterSpacing: '0px', tabularNums: true },
  pinCode: { fontFamily: SANS_PIN_STACK, fontSizePx: 40, fontWeight: 600, lineHeight: 1.1, letterSpacing: '0.16em', tabularNums: true },
  readerSerif: { fontFamily: READER_SERIF_STACK, fontSizePx: 18, fontWeight: 400, lineHeight: 1.85, letterSpacing: '0px' },
  lyricsLine: { fontFamily: LYRICS_STACK, fontSizePx: 30, fontWeight: 600, lineHeight: 1.35, letterSpacing: '-0.018em' },
  tv: {
    detailDisplay: { fontFamily: TV_DISPLAY_STACK, fontSizePx: 50, fontWeight: 600, lineHeight: 1.1, letterSpacing: '-0.022em' },
    editorialSerif: { fontFamily: EDITORIAL_SERIF_STACK, fontSizePx: 38, fontWeight: 400, lineHeight: 1.32, letterSpacing: '-0.01em' },
    lyricsLine: { fontFamily: LYRICS_STACK, fontSizePx: 40, fontWeight: 600, lineHeight: 1.35, letterSpacing: '-0.018em' },
    sectionHeading: { fontFamily: TV_TEXT_STACK, fontSizePx: 22, fontWeight: 600, lineHeight: 1.35, letterSpacing: '-0.01em' },
    leadAiry: { fontFamily: TV_TEXT_STACK, fontSizePx: 20, fontWeight: 400, lineHeight: 1.58, letterSpacing: '-0.008em' },
    navLink: { fontFamily: TV_TEXT_STACK, fontSizePx: 18, fontWeight: 500, lineHeight: 1.2, letterSpacing: '-0.005em' },
    caption: { fontFamily: TV_TEXT_STACK, fontSizePx: 18, fontWeight: 400, lineHeight: 1.4, letterSpacing: '-0.005em', tabularNums: true },
    microSpec: { fontFamily: SANS_NUMERIC_STACK, fontSizePx: 14, fontWeight: 600, lineHeight: 1.1, letterSpacing: '0.04em', tabularNums: true },
    timecode: { fontFamily: SANS_NUMERIC_STACK, fontSizePx: 18, fontWeight: 500, lineHeight: 1.2, letterSpacing: '0px', tabularNums: true },
    pinCode: { fontFamily: SANS_PIN_STACK, fontSizePx: 48, fontWeight: 600, lineHeight: 1.1, letterSpacing: '0.16em', tabularNums: true },
    readerSerif: { fontFamily: READER_SERIF_STACK, fontSizePx: 24, fontWeight: 400, lineHeight: 1.85, letterSpacing: '0px' },
    heroDisplay: { fontFamily: TV_DISPLAY_STACK, fontSizePx: 68, fontWeight: 600, lineHeight: 1.06, letterSpacing: '-0.028em' },
    railHeading: { fontFamily: TV_DISPLAY_STACK, fontSizePx: 28, fontWeight: 600, lineHeight: 1.22, letterSpacing: '-0.012em' },
    cardTitle: { fontFamily: TV_TEXT_STACK, fontSizePx: 20, fontWeight: 500, lineHeight: 1.3, letterSpacing: '0px' },
    bodyMd: { fontFamily: TV_TEXT_STACK, fontSizePx: 20, fontWeight: 400, lineHeight: 1.5, letterSpacing: '0px' },
    buttonLabel: { fontFamily: TV_TEXT_STACK, fontSizePx: 19, fontWeight: 600, lineHeight: 1.15, letterSpacing: '0px' },
  },
} as const satisfies Record<string, TypographySpec | Record<string, TypographySpec>>;

export const rounded = {
  none: 0,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  full: 9999,
} as const;

export const spacing = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 40,
  section: 64,
  sectionLg: 88,
  gutterRail: 20,
  stagePadX: 64,
  mobilePadX: 20,
  tvSafeX: 68,
  tvSafeY: 48,
} as const;

export const motion = {
  press: { durationMs: 140, timingFunction: 'ease-out' },
  cardLift: { durationMs: 340, timingFunction: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
  sheetEnter: { durationMs: 380, timingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)' },
  sheetExit: { durationMs: 200, timingFunction: 'cubic-bezier(0.4, 0, 1, 1)' },
  crossfade: { durationMs: 500, timingFunction: 'ease-in-out' },
  osdIdleHideMs: 3000,
} as const;

export const tvDesignTokens = {
  referenceWidth: 1920,
  referenceHeight: 1080,
  safeInsetX: spacing.tvSafeX,
  safeInsetY: spacing.tvSafeY,
  focusRingColor: colors.primary,
  focusRingWidth: 2,
  focusScale: 1.035,
  colors: {
    canvas: colors.dark.canvas,
    stageSurface: colors.dark.stageSurface,
    videoVoid: colors.dark.videoVoid,
    cardElevated: colors.dark.cardElevated,
    surfaceModal: colors.dark.surfaceModal,
    ink: colors.dark.ink,
    inkOsd: colors.dark.inkOsd,
    inkSecondary: colors.dark.inkSecondary,
    inkMuted: colors.dark.inkMuted,
    hairline: colors.dark.hairline,
    error: colors.error,
    errorContainer: colors.errorContainer,
  },
  typography: typography.tv,
  rounded,
} as const;

export function buildCssVariables(polarity: ThemePolarity = 'dark'): Record<string, string> {
  const base: Record<string, string> = {
    '--mm-color-primary': colors.primary,
    '--mm-color-on-primary': colors.onPrimary,
    '--mm-color-primary-hover': colors.primaryHover,
    '--mm-color-secondary': colors.secondary,
    '--mm-color-on-secondary': colors.onSecondary,
    '--mm-color-secondary-hover': colors.secondaryHover,
    '--mm-color-tertiary': colors.tertiary,
    '--mm-color-on-tertiary': colors.onTertiary,
    '--mm-color-tertiary-hover': colors.tertiaryHover,
    '--mm-color-danger': colors.dangerSolid,
    '--mm-color-on-danger': colors.onDangerSolid,
    '--mm-color-video-void': colors.dark.videoVoid,
    '--mm-color-ink-osd': colors.dark.inkOsd,
    '--mm-color-osd-scrim': colors.dark.osdScrim,
    '--mm-radius-none': '0px',
    '--mm-radius-xs': `${rounded.xs}px`,
    '--mm-radius-sm': `${rounded.sm}px`,
    '--mm-radius-md': `${rounded.md}px`,
    '--mm-radius-lg': `${rounded.lg}px`,
    '--mm-radius-xl': `${rounded.xl}px`,
    '--mm-radius-xxl': `${rounded.xxl}px`,
    '--mm-radius-full': `${rounded.full}px`,
    '--mm-space-stage-x': `${spacing.stagePadX}px`,
    '--mm-space-mobile-x': `${spacing.mobilePadX}px`,
    '--mm-space-section': `${spacing.section}px`,
    '--mm-space-gutter': `${spacing.gutterRail}px`,
    '--mm-font-sans': SANS_TEXT_STACK,
    '--mm-font-display': SANS_DISPLAY_STACK,
    '--mm-font-reader': READER_SERIF_STACK,
    '--mm-motion-press': `${motion.press.durationMs}ms ${motion.press.timingFunction}`,
    '--mm-motion-card': `${motion.cardLift.durationMs}ms ${motion.cardLift.timingFunction}`,
    '--mm-motion-sheet-in': `${motion.sheetEnter.durationMs}ms ${motion.sheetEnter.timingFunction}`,
    '--mm-motion-sheet-out': `${motion.sheetExit.durationMs}ms ${motion.sheetExit.timingFunction}`,
  };

  if (polarity === 'light') {
    return {
      ...base,
      '--mm-canvas': colors.light.canvas,
      '--mm-surface-1': colors.light.surface1,
      '--mm-surface-modal': colors.light.surface1,
      '--mm-surface-2': colors.light.surface2,
      '--mm-surface-3': colors.light.surface3,
      '--mm-ink': colors.light.ink,
      '--mm-ink-secondary': colors.light.inkSecondary,
      '--mm-ink-muted': colors.light.inkMuted,
      '--mm-hairline': colors.light.hairline,
      '--mm-status-ok-fg': colors.status.okFgLight,
      '--mm-status-ok-bg': colors.status.okBgLight,
      '--mm-status-warn-fg': colors.status.warnFgLight,
      '--mm-status-warn-bg': colors.status.warnBgLight,
      '--mm-status-err-fg': colors.status.errFgLight,
      '--mm-status-err-bg': colors.status.errBgLight,
    };
  }

  if (polarity === 'sepia') {
    return {
      ...base,
      '--mm-canvas': colors.sepia.canvas,
      '--mm-surface-1': colors.sepia.surface1,
      '--mm-surface-modal': colors.sepia.surface1,
      '--mm-surface-2': colors.sepia.canvas,
      '--mm-surface-3': colors.sepia.hairline,
      '--mm-ink': colors.sepia.ink,
      '--mm-ink-secondary': colors.sepia.inkSecondary,
      '--mm-ink-muted': colors.sepia.inkSecondary,
      '--mm-hairline': colors.sepia.hairline,
      '--mm-status-ok-fg': colors.status.okFgLight,
      '--mm-status-ok-bg': colors.status.okBgLight,
      '--mm-status-warn-fg': colors.status.warnFgLight,
      '--mm-status-warn-bg': colors.status.warnBgLight,
      '--mm-status-err-fg': colors.status.errFgLight,
      '--mm-status-err-bg': colors.status.errBgLight,
    };
  }

  return {
    ...base,
    '--mm-canvas': colors.dark.canvas,
    '--mm-surface-1': colors.dark.stageSurface,
    '--mm-surface-2': colors.dark.cardElevated,
    '--mm-surface-3': colors.dark.surfaceHover,
    '--mm-surface-modal': colors.dark.surfaceModal,
    '--mm-ink': colors.dark.ink,
    '--mm-ink-secondary': colors.dark.inkSecondary,
    '--mm-ink-muted': colors.dark.inkMuted,
    '--mm-hairline': colors.dark.hairline,
    '--mm-status-ok-fg': colors.status.okFgDark,
    '--mm-status-ok-bg': colors.status.okBgDark,
    '--mm-status-warn-fg': colors.status.warnFgDark,
    '--mm-status-warn-bg': colors.status.warnBgDark,
    '--mm-status-err-fg': colors.error,
    '--mm-status-err-bg': colors.errorContainer,
  };
}

export function renderDesignTokenStylesheet(): string {
  const formatBlock = (selector: string, vars: Record<string, string>) => {
    const entries = Object.entries(vars).map(([k, v]) => `  ${k}: ${v};`).join('\n');
    return `${selector} {\n${entries}\n}`;
  };
  return [
    formatBlock(':root, [data-theme="dark"]', buildCssVariables('dark')),
    formatBlock('[data-theme="light"]', buildCssVariables('light')),
    formatBlock('[data-theme="sepia"]', buildCssVariables('sepia')),
    `@media (prefers-reduced-motion: reduce) {\n  :root, [data-theme] {\n    --mm-motion-press: 80ms linear;\n    --mm-motion-card: 80ms linear;\n    --mm-motion-sheet-in: 80ms linear;\n    --mm-motion-sheet-out: 80ms linear;\n  }\n}`,
  ].join('\n\n');
}

function parseHexRgb(hex: string): [number, number, number] {
  const normalized = hex.trim().replace(/^#/, '');
  if (normalized.length !== 6 && normalized.length !== 8) {
    throw new Error(`Unsupported hex color: ${hex}`);
  }
  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) throw new Error(`Invalid hex color: ${hex}`);
  return [r, g, b];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** Compute WCAG 2.1 sRGB contrast ratio (>= 4.5 required for AA normal text). */
export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(parseHexRgb(foregroundHex));
  const l2 = relativeLuminance(parseHexRgb(backgroundHex));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}
