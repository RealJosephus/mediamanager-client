import { inferCjkFromTag, type CjkGlyphVariant } from '@mediamanager/i18n';
import { useDeviceFormats } from '@mediamanager/i18n/react';
import { requireOptionalNativeModule } from 'expo';
import { Children, type ComponentProps } from 'react';
import { Text as NativeText } from 'react-native';

type Families = Partial<Record<CjkGlyphVariant, string>>;
let installed: Families | undefined;
function families() {
  return installed ??= requireOptionalNativeModule<{ glyphFamilies(): Families }>('TVTypography')?.glyphFamilies() ?? {};
}

const eastAsian = /[\u2e80-\u312f\u31a0-\u31ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff66-\uff9f\ud840-\ud88f]/;
function hasGlyphs(value: unknown) {
  return typeof value === 'string' && eastAsian.test(value);
}

export function Text({ lang, children, style, ...props }: ComponentProps<typeof NativeText> & { lang?: string }) {
  const { cjk } = useDeviceFormats();
  const localized = hasGlyphs(children) || (Array.isArray(children) && Children.toArray(children).some(hasGlyphs));
  const family = localized ? families()[(lang && inferCjkFromTag(lang)) || cjk] : undefined;
  return <NativeText {...props} accessibilityLanguage={lang || props.accessibilityLanguage}
    style={[style, family ? { fontFamily: family } : undefined]}>{children}</NativeText>;
}
