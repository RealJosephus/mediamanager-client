import assert from 'node:assert/strict';
import { test } from 'node:test';
import { english, messageFields } from '../../packages/i18n/src/en.ts';
import { i18n, localeTag, mediaLanguageName, message, textDirection } from '../../packages/i18n/src/index.ts';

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
