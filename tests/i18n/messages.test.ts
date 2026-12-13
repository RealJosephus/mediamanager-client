import assert from 'node:assert/strict';
import { test } from 'node:test';
import { english, messageFields } from '../../packages/i18n/src/en.ts';
import {
  applyLocaleEnvironment, createMediaCollator, formatWallClockTime, i18n, languageMatchesPreference,
  localeTag, mediaLanguageName, message, metadataFallbackChain, resolveCjkGlyphVariant,
  resolveFormatLocale, resolveMetadataLocale, textDirection, translateServerContractTerm,
} from '../../packages/i18n/src/index.ts';

test('determines direction from the language and script of a BCP 47 tag', () => {
  assert.equal(localeTag('es-ar'), 'es-AR');
  assert.equal(localeTag('invalid_tag'), 'en-US');
  assert.equal(textDirection('es-AR'), 'ltr');
  assert.equal(textDirection('ar-EG'), 'rtl');
  assert.equal(textDirection('ar-Latn'), 'ltr');
  assert.equal(textDirection('he-IL'), 'rtl');
});

test('resolves regional resources, interpolates ICU fields and falls back to English', async () => {
  const original = i18n.language;
  try {
    i18n.addResourceBundle('zh-TW', 'player', { numberedTrack: 'Test track {number}' });
    await i18n.changeLanguage('zh-HK');
    assert.equal(message('player:numberedTrack', { number: 2 }), 'Test track 2');
    assert.equal(message('common:play'), 'Play');
    await i18n.changeLanguage('es-AR');
    assert.equal(message('player:numberedTrack', { number: 2 }), 'Track 2');
  } finally {
    i18n.removeResourceBundle('zh-TW', 'player');
    await i18n.changeLanguage(original);
  }
});

test('declares the interpolation fields used by the English resources', () => {
  const fields: Record<string, string[]> = {};
  for (const [namespace, messages] of Object.entries(english)) {
    for (const [key, text] of Object.entries(messages)) {
      const names = [...text.matchAll(/\{([A-Za-z]\w*)\s*(?=[,}])/g)].map(match => match[1]!);
      if (names.length) fields[namespace + ':' + key] = [...new Set(names)].sort();
    }
  }
  assert.deepEqual(fields, messageFields);
});

test('names media languages in the resolved UI language and preserves unfamiliar metadata', async () => {
  const original = i18n.language;
  try {
    await i18n.changeLanguage('en-US');
    assert.equal(mediaLanguageName('eng'), 'English');
    assert.equal(mediaLanguageName('ger'), 'German');
    assert.equal(mediaLanguageName('deu'), 'German');
    assert.equal(mediaLanguageName('zh-Hant'), 'Traditional Chinese');
    assert.equal(mediaLanguageName('qaa'), 'qaa');
    assert.equal(mediaLanguageName('custom_tag'), 'custom_tag');
    assert.equal(mediaLanguageName(' UND '), undefined);
    assert.equal(mediaLanguageName(undefined), undefined);
    i18n.addResourceBundle('de', 'common', { play: 'Play' });
    await i18n.changeLanguage('de');
    assert.equal(mediaLanguageName('jpn'), 'Japanisch');
    await i18n.changeLanguage('es-AR');
    assert.equal(mediaLanguageName('jpn'), 'Japanese');
  } finally {
    i18n.removeResourceBundle('de', 'common');
    await i18n.changeLanguage(original);
  }
});

test('decouples all 5 language dimensions, RTL DOM mirroring, CJK glyph routing, collators, and server contracts', async () => {
  const original = i18n.language;
  try {
    const fakeRoot = { lang: 'en-US', dir: 'ltr', dataset: {} as Record<string, string | undefined> };
    const rtlApplied = await applyLocaleEnvironment({
      uiLocale: 'ar-EG',
      collatorLocale: 'ja-JP',
      cjkGlyphVariant: 'auto',
      rootElement: fakeRoot,
    });
    assert.equal(rtlApplied.uiLocale, 'ar-EG');
    assert.equal(rtlApplied.direction, 'rtl');
    assert.equal(rtlApplied.cjk, 'ja-JP');
    assert.equal(fakeRoot.lang, 'ar-EG');
    assert.equal(fakeRoot.dir, 'rtl');
    assert.equal(fakeRoot.dataset.cjk, 'ja-JP');

    // Dimension 2 & 3 decouple format and discovery locales from UI display locale.
    assert.equal(resolveFormatLocale('en-GB', 'ar-EG'), 'en-GB');
    assert.equal(resolveFormatLocale('follow-ui', 'en-US'), 'en-US');
    assert.equal(resolveMetadataLocale('zh-TW', 'en-US'), 'zh-TW');
    assert.deepEqual(metadataFallbackChain('zh-TW', 'en-US').slice(0, 3), ['zh-TW', 'zh-Hant', 'zh-HK']);

    const sampleTime = Date.UTC(2026, 5, 15, 21, 45);
    assert.match(formatWallClockTime(sampleTime, 'en-GB', 'h23', 'en-US'), /\d{2}:\d{2}/);

    // Dimension 4 matches ISO 639-2B/T and BCP 47 audio/subtitle language codes.
    assert.equal(languageMatchesPreference('eng', 'en-US', 'en-US'), true);
    assert.equal(languageMatchesPreference('ger', 'deu', 'en-US'), true);
    assert.equal(languageMatchesPreference('fre', 'fra', 'en-US'), true);
    assert.equal(languageMatchesPreference('jpn', 'follow-ui', 'ja-JP'), true);
    assert.equal(languageMatchesPreference('zh-Hant', 'zh-TW', 'en-US'), true);
    assert.equal(languageMatchesPreference('zh-Hans', 'zh-TW', 'en-US'), false);
    assert.equal(languageMatchesPreference('eng', 'original', 'en-US'), false);
    assert.equal(languageMatchesPreference('eng', 'off', 'en-US'), false);

    // Dimension 5 numeric collator sorts Episode 2 before Episode 10 and resolves regional Han glyphs.
    const collator = createMediaCollator('en-US', 'en-US');
    const episodes = ['Episode 10', 'Episode 2', 'Episode 1'].sort(collator.compare);
    assert.deepEqual(episodes, ['Episode 1', 'Episode 2', 'Episode 10']);
    assert.equal(resolveCjkGlyphVariant('auto', 'follow-ui', 'zh-HK'), 'zh-HK');
    assert.equal(resolveCjkGlyphVariant('zh-TW', 'ja-JP', 'en-US'), 'zh-TW');
    assert.equal(resolveCjkGlyphVariant('auto', 'follow-ui', 'ko-KR'), 'ko-KR');

    // Server English contract semantic mapping resolves localized labels and preserves unknown terms.
    await i18n.changeLanguage('en-US');
    assert.equal(translateServerContractTerm('task', 'Scan Media Library'), 'Scan media library');
    assert.equal(translateServerContractTerm('vfsState', 'read-only'), 'Read-only');
    assert.equal(translateServerContractTerm('deliveryMode', 'redirect-proxy'), 'Redirect to proxy');
    assert.equal(translateServerContractTerm('backupError', 'insufficient_space'), 'Insufficient free space on the backup volume.');
    assert.equal(translateServerContractTerm('task', 'Custom Plugin Task'), 'Custom Plugin Task');
  } finally {
    await i18n.changeLanguage(original);
  }
});
