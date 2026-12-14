import type { english } from './en.ts';

export const localeLoaders = {
  'en-GB': () => import('./locales/en-GB.ts'),
  'zh-CN': () => import('./locales/zh-CN.ts'),
  'zh-TW': () => import('./locales/zh-TW.ts'),
  'zh-HK': () => import('./locales/zh-HK.ts'),
  'ja-JP': () => import('./locales/ja-JP.ts'),
  'ko-KR': () => import('./locales/ko-KR.ts'),
  'de-DE': () => import('./locales/de-DE.ts'),
  'fr-FR': () => import('./locales/fr-FR.ts'),
  'es-ES': () => import('./locales/es-ES.ts'),
  'ar-EG': () => import('./locales/ar-EG.ts'),
  'he-IL': () => import('./locales/he-IL.ts'),
} satisfies Record<string, () => Promise<{ default: typeof english }>>;

export type ResourceLocale = keyof typeof localeLoaders | 'en-US';
