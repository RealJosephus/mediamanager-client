import { createMessageLookup } from '../../plugin-sdk/src/locale.ts';
import enUS from './locales/en-US.json' with { type: 'json' };
import enGB from './locales/en-GB.json' with { type: 'json' };
import zhCN from './locales/zh-CN.json' with { type: 'json' };
import zhTW from './locales/zh-TW.json' with { type: 'json' };
import zhHK from './locales/zh-HK.json' with { type: 'json' };
import jaJP from './locales/ja-JP.json' with { type: 'json' };
import koKR from './locales/ko-KR.json' with { type: 'json' };
import deDE from './locales/de-DE.json' with { type: 'json' };
import frFR from './locales/fr-FR.json' with { type: 'json' };
import esES from './locales/es-ES.json' with { type: 'json' };
import arEG from './locales/ar-EG.json' with { type: 'json' };
import heIL from './locales/he-IL.json' with { type: 'json' };

export const resources = {
  'en-US': enUS,
  'en-GB': enGB,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  'zh-HK': zhHK,
  'ja-JP': jaJP,
  'ko-KR': koKR,
  'de-DE': deDE,
  'fr-FR': frFR,
  'es-ES': esES,
  'ar-EG': arEG,
  'he-IL': heIL,
};

export function browserMessages(locale) {
  return createMessageLookup(resources, locale);
}
