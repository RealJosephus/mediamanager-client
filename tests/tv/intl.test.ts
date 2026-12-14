import assert from 'node:assert/strict';
import test from 'node:test';

test('TV initializes the message catalog with only the platform date, number and collation services', async t => {
  const builtins = [Intl.DateTimeFormat, Intl.NumberFormat, Intl.Collator];
  for (const key of ['getCanonicalLocales', 'Locale', 'PluralRules', 'DisplayNames']) {
    const descriptor = Object.getOwnPropertyDescriptor(Intl, key)!;
    t.after(() => { Object.defineProperty(Intl, key, descriptor); });
    assert.ok(Reflect.deleteProperty(Intl, key));
  }
  await import('../../apps/tv/intl.ts');
  const { applyLocaleEnvironment, i18n, inferCjkFromTag, mediaLanguageName, message, textDirection, supportedLocaleCatalog } =
    await import('../../packages/i18n/src/index.ts');
  assert.deepEqual([Intl.DateTimeFormat, Intl.NumberFormat, Intl.Collator], builtins);
  assert.equal(new Intl.Locale('eng').language, 'en');
  assert.equal(textDirection('es-AR'), 'ltr');
  assert.equal(textDirection('he-IL'), 'rtl');
  assert.equal(inferCjkFromTag('zh-Hant-HK'), 'zh-HK');
  assert.equal(inferCjkFromTag('zh-Hans-HK'), 'zh-CN');
  assert.equal(inferCjkFromTag('zh-Hant'), 'zh-TW');
  assert.equal(inferCjkFromTag('ja'), 'ja-JP');
  assert.equal(inferCjkFromTag('ko'), 'ko-KR');
  assert.equal(inferCjkFromTag('es-AR'), undefined);
  for (const { value } of supportedLocaleCatalog) {
    await applyLocaleEnvironment({ uiLocale: value });
    assert.equal(i18n.resolvedLanguage, value);
    assert.ok(Intl.DisplayNames.supportedLocalesOf(value).length, value);
    assert.ok(Intl.PluralRules.supportedLocalesOf(value).length, value);
    assert.doesNotMatch(message('danmaku:preview', { count: 2, offset: 0.5 }), /[{}]/, value);
  }
  await applyLocaleEnvironment({ uiLocale: 'de-DE' });
  assert.equal(mediaLanguageName('jpn'), 'Japanisch');
  assert.match(message('danmaku:preview', { count: 2, offset: 0.5 }), /2 Regeln.*0,5/);
  await applyLocaleEnvironment({ uiLocale: 'ar-EG' });
  assert.equal(new Intl.PluralRules('ar-EG').select(2), 'two');
  assert.notEqual(message('workspace:matchCount', { count: 2 }), message('workspace:matchCount', { count: 1 }));
});
