import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { english, messageFields } from '../../packages/i18n/src/en.ts';
import { localeLoaders } from '../../packages/i18n/src/locales.ts';
import {
  accountTrackSettings, applyLocaleEnvironment, createMediaCollator, formatMeasurement, formatProgressPercent, formatReadingRange,
  formatWallClockTime, i18n, languageMatchesPreference,
  extensionLabels, headsetNotice, ruleTransferLabels, videoOutputNotice, preferredTracks, supportedLocaleCatalog, type TrackPreferences,
  inlineStep, localeTag, mediaLanguageName, mediaTrackLabel, message, metadataFallbackChain, orderMediaTracks, resolveCjkGlyphVariant,
  resolveFormatLocale, resolveMetadataLocale, textDirection, translateServerContractTerm,
} from '../../packages/i18n/src/index.ts';

test('reader ranges follow the counter digits without adding thousands separators', () => {
  assert.equal(formatReadingRange(2000, 'en-US'), '1–2000');
  assert.equal(formatReadingRange(325, 'ar-EG-u-nu-arab'), '١–٣٢٥');
  assert.equal(formatReadingRange(undefined, 'en-US'), '0%–100%');
});

test('progress reserves zero and completion for the actual endpoints in the selected locale', () => {
  assert.deepEqual([0, .00001, .01, .335, .99, .99999, 1].map(n => formatProgressPercent(n, 'en-US')),
    ['0%', '<1%', '1%', '34%', '99%', '>99%', '100%']);
  for (const locale of ['de-DE', 'ar-EG']) {
    assert.equal(formatProgressPercent(.001, locale), '<' + formatMeasurement(.01, locale, 0, 'percent'));
    assert.equal(formatProgressPercent(.998, locale), '>' + formatMeasurement(.99, locale, 0, 'percent'));
  }
});

test('track choices respect manual audio, forced captions, script and unconfigured server defaults', () => {
  const tracks = [
    { kind: 'audio', index: 0, language: 'eng', default: true },
    { kind: 'audio', index: 4, language: 'chi' },
    { kind: 'subtitle', index: 1, language: 'zh-CN' },
    { kind: 'subtitle', index: 2, language: 'zh-Hant' },
    { kind: 'subtitle', index: 9, language: 'zh-TW', forced: true },
  ] as const;
  const defaults: TrackPreferences = { uiLocale: 'zh-HK', audioLanguage: 'zho', subtitleLanguage: 'follow-ui', subtitleMode: 'Smart' };
  assert.deepEqual(preferredTracks(tracks, defaults), {});
  const user = { ...defaults, preferAudio: true, preferSubtitles: true };
  assert.deepEqual(preferredTracks(tracks, user), { audio: 4, subtitle: 9 });
  assert.deepEqual(preferredTracks(tracks, user, 0), { audio: 4, subtitle: 2 });
  assert.deepEqual(preferredTracks(tracks, { ...user, subtitleMode: 'Always' }), { audio: 4, subtitle: 2 });
  assert.deepEqual(preferredTracks(tracks, { ...user, subtitleLanguage: 'off' }), { audio: 4, subtitle: -1 });
  assert.deepEqual(preferredTracks(tracks, { ...user, audioLanguage: 'jpn', subtitleMode: 'OnlyForced', subtitleLanguage: 'eng' }),
    { subtitle: -1 });
  assert.deepEqual(accountTrackSettings(user), {
    audioLanguage: 'zho', subtitleLanguage: 'zh-Hant', playDefaultAudio: false, subtitleMode: 'Smart',
  });
  assert.deepEqual(accountTrackSettings({ ...user, audioLanguage: 'original', subtitleLanguage: 'off' }),
    { audioLanguage: '', subtitleLanguage: '', playDefaultAudio: true, subtitleMode: 'None' });
  assert.equal(accountTrackSettings({ ...user, audioLanguage: 'follow-ui', uiLocale: 'de-DE' }).audioLanguage, 'deu');
});

test('long track menus surface the preferred script and language without renumbering decoder tracks', () => {
  const tracks = [
    { id: 21, language: 'ger' }, { id: 4, language: 'jpn' }, { id: 2, language: 'eng' },
    { id: 9, language: 'zho', title: 'zh-Hans.Simplified' },
    { id: 7, language: 'zho', title: 'zh-Hant.Traditional' },
    { id: 51, language: 'en', title: 'Commentary' }, { id: 12, title: 'cht' },
  ];
  const prefs: TrackPreferences = { uiLocale: 'zh-HK', audioLanguage: 'original', subtitleLanguage: 'follow-ui', subtitleMode: 'Default' };
  const ids = (changes: Partial<TrackPreferences>, kind: 'audio' | 'subtitle' = 'subtitle') =>
    orderMediaTracks(tracks, kind, { ...prefs, ...changes }).map(track => track.id);
  assert.deepEqual(ids({}), [7, 12, 9, 21, 4, 2, 51]);
  assert.deepEqual(ids({ uiLocale: 'zh-CN' }), [9, 7, 12, 21, 4, 2, 51]);
  assert.deepEqual(ids({ subtitleLanguage: 'eng' }), [2, 51, 21, 4, 9, 7, 12]);
  assert.deepEqual(ids({ audioLanguage: 'ja' }, 'audio'), [4, 21, 2, 9, 7, 51, 12]);
  assert.equal(orderMediaTracks(tracks, 'audio', prefs), tracks);
  assert.equal(orderMediaTracks(tracks, 'subtitle', { ...prefs, subtitleLanguage: 'off' }), tracks);
  const short = tracks.slice(0, 5);
  assert.equal(orderMediaTracks(short, 'subtitle', prefs), short);
  assert.deepEqual(tracks.map(track => track.id), [21, 4, 2, 9, 7, 51, 12]);
});

test('measurement precision follows the selected region without grouping pixel or frame counts', () => {
  assert.equal(formatMeasurement(3840, 'en-US'), '3840');
  assert.equal(formatMeasurement(1, 'de-DE', 1), '1,0');
  assert.equal(formatMeasurement(0.125, 'en-US', 1, 'percent'), '12.5%');
  assert.equal(formatMeasurement(0.125, 'de-DE', 1, 'percent'), new Intl.NumberFormat('de-DE', {
    style: 'percent', maximumFractionDigits: 1,
  }).format(0.125));
});

test('determines direction from the language and script of a BCP 47 tag', () => {
  assert.equal(localeTag('es-ar'), 'es-AR');
  assert.equal(localeTag('invalid_tag'), 'en-US');
  assert.equal(textDirection('es-AR'), 'ltr');
  assert.equal(textDirection('ar-EG'), 'rtl');
  assert.equal(textDirection('ar-Latn'), 'ltr');
  assert.equal(textDirection('he-IL'), 'rtl');
  for (const [locale, forward] of [['es-AR', true], ['ar-EG', false], ['ar-Latn', true], ['he-IL', false]] as const) {
    assert.equal(inlineStep(forward, textDirection(locale)), 1);
    assert.equal(inlineStep(!forward, textDirection(locale)), -1);
  }
});

test('resolves regional resources, interpolates ICU fields and falls back to English', async () => {
  const original = i18n.language;
  try {
    await applyLocaleEnvironment({ uiLocale: 'zh-MO' });
    const hk = (await localeLoaders['zh-HK']()).default;
    assert.equal(i18n.resolvedLanguage, 'zh-HK');
    assert.equal(message('player:numberedTrack', { number: 2 }), hk.player.numberedTrack.replace('{number}', '2'));
    await applyLocaleEnvironment({ uiLocale: 'zh-Hant' });
    assert.equal(i18n.resolvedLanguage, 'zh-TW');
    await applyLocaleEnvironment({ uiLocale: 'es-AR' });
    assert.equal(message('player:numberedTrack', { number: 2 }), 'Pista 2');
    await applyLocaleEnvironment({ uiLocale: 'en-AU' });
    assert.equal(message('catalog:favorites'), 'Favourites');
    await applyLocaleEnvironment({ uiLocale: 'is-IS' });
    assert.equal(message('common:play'), 'Play');
  } finally {
    await i18n.changeLanguage(original);
  }
});

test('Chinese episode labels separate the season from both single and combined episodes', async () => {
  const original = i18n.language;
  try {
    for (const uiLocale of ['zh-CN', 'zh-HK', 'zh-TW']) {
      await applyLocaleEnvironment({ uiLocale });
      assert.equal(message('library:episodeCode', { season: 1, episode: 8 }), '第 1 季 第 8 集');
      assert.equal(message('library:episodeRange', { season: 1, episode: 8, end: 9 }), '第 1 季 第 8–9 集');
    }
  } finally { await i18n.changeLanguage(original); }
});

test('native notices follow the current language and never display an exception or a local path', async () => {
  const original = i18n.language;
  try {
    await applyLocaleEnvironment({ uiLocale: 'zh-CN' });
    assert.equal(videoOutputNotice('color-mismatch'), '直接输出时视频颜色失真，已切换到 GPU 渲染。');
    assert.equal(headsetNotice('layout-read'), '无法读取已保存的头显布局。');
    await applyLocaleEnvironment({ uiLocale: 'de-DE' });
    assert.equal(videoOutputNotice('frame-timeout'), message('diagnostics:frameTimeout'));
    assert.equal(headsetNotice('restore-failed'), message('diagnostics:headsetRestore'));
    assert.equal(videoOutputNotice('IllegalStateException at /private/file'), message('player:directOutputFallback'));
    assert.equal(headsetNotice('FileNotFound /private/movie'), message('diagnostics:immersiveFailed'));
  } finally { await i18n.changeLanguage(original); }
});

test('only the latest request may update the interface or the root after a lazy import', async () => {
  const rootElement = { lang: '', dir: '', dataset: {} };
  await Promise.all(['ar-EG', 'ja-JP', 'he-IL', 'en-US'].map(uiLocale =>
    applyLocaleEnvironment({ uiLocale, rootElement })));
  assert.equal(i18n.resolvedLanguage, 'en-US');
  assert.deepEqual(rootElement, { lang: 'en-US', dir: 'ltr', dataset: { cjk: 'zh-CN' } });
});

test('every selectable language has complete namespaces, matching ICU fields and renderable messages', async () => {
  const original = i18n.language;
  assert.deepEqual(supportedLocaleCatalog.map(item => item.value).sort(), ['en-US', ...Object.keys(localeLoaders)].sort());
  const fields: Record<string, readonly string[]> = messageFields;
  try {
    for (const { value } of supportedLocaleCatalog) {
      await applyLocaleEnvironment({ uiLocale: value });
      assert.equal(i18n.resolvedLanguage, value);
      const pack = value === 'en-US' ? english : (await localeLoaders[value]()).default;
      const disclosure = extensionLabels();
      assert.equal(disclosure[english.extensions.prompt], pack.extensions.prompt);
      assert.equal(disclosure[english.extensions.warning], pack.extensions.warning);
      assert.equal(disclosure[english.extensions.install], pack.extensions.install);
      assert.deepEqual(ruleTransferLabels(), { lang: value, dir: textDirection(value), ...pack.transfer });
      assert.deepEqual(Object.keys(pack).sort(), Object.keys(english).sort());
      let changed = 0, total = 0;
      for (const ns of Object.keys(english) as Array<keyof typeof english>) {
        const base: Record<string, string> = english[ns];
        // JSON.parse alone silently lets a later message overwrite a label.
        const raw = await readFile(new URL(`../../packages/i18n/src/${value}/${ns}.json`, import.meta.url), 'utf8');
        const keys = [...raw.matchAll(/^\s*("(?:[^"\\]|\\.)+")\s*:/gm)].map(match => JSON.parse(match[1]!));
        assert.deepEqual(keys.sort(), Object.keys(base).sort(), value + ' ' + ns + ' unique keys');
        assert.deepEqual(Object.keys(pack[ns]).sort(), Object.keys(base).sort(), value + ' ' + ns);
        assert.ok(i18n.hasResourceBundle(value, ns));
        for (const [key, text] of Object.entries(pack[ns])) {
          const id = ns + ':' + key, context = value + ' ' + id;
          if (text !== base[key]) changed++;
          total++;
          const names = [...text.matchAll(/\{([A-Za-z]\w*)\s*(?=[,}])/g)].map(match => match[1]!);
          assert.deepEqual([...new Set(names)].sort(), [...(fields[id] ?? [])].sort(), context);
          for (const number of names.includes('count') ? [0, 1, 2, 5, 23] : [2]) {
            const result = i18n.t(id, Object.fromEntries(names.map(name => [name, number])));
            assert.ok(result.trim() && result !== id, context);
            assert.doesNotMatch(result, /[{}]/, context);
          }
        }
      }
      if (value !== 'en-US') assert.ok(changed > (value === 'en-GB' ? 10 : total * 0.8), value);
    }
  } finally { await i18n.changeLanguage(original); }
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
    assert.equal(mediaLanguageName('CHT'), 'Traditional Chinese');
    assert.equal(mediaLanguageName('chs'), 'Simplified Chinese');
    assert.equal(mediaTrackLabel({ title: 'chs' }, 1), 'Simplified Chinese');
    assert.equal(mediaTrackLabel({ title: 'CHT', language: 'und' }, 1), 'Traditional Chinese');
    assert.equal(mediaTrackLabel({ title: 'CHS · Team A' }, 1), 'CHS · Team A');
    assert.equal(mediaTrackLabel({ title: 'CHS', language: 'jpn' }, 1), 'CHS · Japanese');
    assert.equal(mediaLanguageName('qaa'), 'qaa');
    assert.equal(mediaLanguageName('custom_tag'), 'custom_tag');
    assert.equal(mediaLanguageName(' UND '), undefined);
    assert.equal(mediaLanguageName(undefined), undefined);
    await applyLocaleEnvironment({ uiLocale: 'de' });
    assert.equal(mediaLanguageName('jpn'), 'Japanisch');
    assert.equal(mediaTrackLabel({ language: 'jpn', title: 'Japanese' }, 1), 'Japanisch');
    assert.equal(mediaTrackLabel({ language: 'jpn', title: 'Japanese commentary' }, 1), 'Japanese commentary · Japanisch');
    assert.equal(mediaTrackLabel({ language: 'por', title: 'Brazilian Portuguese' }, 2), mediaLanguageName('pt-BR'));
    assert.equal(mediaTrackLabel({ language: 'spa', title: 'European' }, 3), mediaLanguageName('es-ES'));
    for (const [language, title, locale] of [
      ['es-419', 'es-419.Latin American', 'es-419'], ['spa', 'es-ES.European', 'es-ES'],
      ['por', 'pt-BR.Brazilian', 'pt-BR'], ['pt-PT', 'pt-pt.European', 'pt-PT'],
      ['zho', 'zh-Hant.Traditional', 'zh-Hant'],
    ] as const) assert.equal(mediaTrackLabel({ language, title }, 1), mediaLanguageName(locale));
    for (const [language, title] of [
      ['es-ES', 'es-419.Latin American'], ['pt-PT', 'pt-BR.Brazilian'], ['es-419', 'es-419.Latin American · Team A'],
      ['por', 'es-ES.European'], ['jpn', 'zh-Hans.Simplified'],
    ] as const) assert.equal(mediaTrackLabel({ language, title }, 1), title + ' · ' + mediaLanguageName(language));
    await applyLocaleEnvironment({ uiLocale: 'es-ES' });
    await i18n.changeLanguage('es-AR');
    assert.equal(mediaLanguageName('jpn'), new Intl.DisplayNames('es-ES', { type: 'language' }).of('ja'));
  } finally {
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
    assert.equal(languageMatchesPreference('cht', 'zh-TW', 'en-US'), true);
    assert.equal(languageMatchesPreference('chs', 'zh-TW', 'en-US'), false);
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
    assert.equal(translateServerContractTerm('backupError', 'unverified'),
      'Could not verify the saved backup. Check the archive list before trying again.');
    assert.equal(translateServerContractTerm('task', 'Custom Plugin Task'), 'Custom Plugin Task');
  } finally {
    await i18n.changeLanguage(original);
  }
});
