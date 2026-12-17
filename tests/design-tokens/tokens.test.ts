import assert from 'node:assert/strict';
import test from 'node:test';
import { workspaceIconIds } from '../../packages/plugin-sdk/src/index.ts';
import { readingColors } from '../../packages/app-state/src/reading.ts';
import {
  chrome, folioVectors, icons, isIconName, mediaGrid, sourceBadgeCells, tileColumns, viewportClass, buildCssVariables, colors, contrastRatio, readerFontStack, renderDesignTokenStylesheet, rounded, spacing, tvDesignTokens, typography,
} from '../../packages/design-tokens/src/index.ts';

test('source badges grow from the lower left and reserve the far corner for overflow', () => {
  const cells = sourceBadgeCells(8);
  assert.deepEqual(cells.map(({ x, y }) => [x, y]), [[0, 0], [0, 1], [1, 0], [1, 1], [0, 2], [2, 0], [1, 2], [2, 1]]);
  assert.equal(cells.some(cell => cell.more), false);
  for (let count = 1; count <= 8; count++) assert.deepEqual(sourceBadgeCells(count), cells.slice(0, count));
  assert.equal(cells[1]!.delay, cells[2]!.delay);
  assert.ok(cells[3]!.delay > cells[2]!.delay);
  const overflow = sourceBadgeCells(9);
  assert.deepEqual(overflow.slice(0, 8), cells);
  assert.equal(overflow[8]!.more, true);
  assert.equal(overflow[8]!.x, 2);
  assert.equal(overflow[8]!.y, 2);
  assert.deepEqual(sourceBadgeCells(100), overflow);
});

test('neutral dark, light, and sepia token pairs meet WCAG 2.1 AA contrast and video void zero-radius rules', () => {
  assert.ok(contrastRatio(colors.primary, colors.onPrimary) >= 19);
  assert.ok(contrastRatio(colors.secondary, colors.onSecondary) >= 16);
  assert.ok(contrastRatio(colors.dark.ink, colors.dark.canvas) >= 15);
  assert.ok(contrastRatio(colors.dark.inkOsd, colors.dark.videoVoid) >= 14);
  assert.ok(contrastRatio(colors.dark.inkSecondary, colors.dark.canvas) >= 7);
  assert.ok(contrastRatio(colors.light.ink, colors.light.canvas) >= 14);
  assert.ok(contrastRatio(colors.light.inkSecondary, colors.light.surface1) >= 7);
  assert.ok(contrastRatio(colors.sepia.ink, colors.sepia.surface1) >= 12);
  assert.ok(contrastRatio(colors.onDangerSolid, colors.dangerSolid) >= 4.5);

  // Video stage and controlled OSD white invariants.
  assert.equal(colors.dark.videoVoid, '#000000');
  assert.equal(colors.dark.inkOsd, '#E5E5EA');
  assert.equal(rounded.none, 0);
  assert.equal(rounded.md, 12);
  assert.equal(rounded.full, 9999);

  // Dynamic numeric typography requires tabular numerals.
  assert.equal(typography.caption.tabularNums, true);
  assert.equal(typography.microSpec.tabularNums, true);
  assert.equal(typography.timecode.tabularNums, true);
  assert.equal(typography.pinCode.tabularNums, true);

  // TV 10-foot safe area & focus scaling tokens.
  assert.equal(tvDesignTokens.safeInsetX, spacing.tvSafeX);
  assert.equal(tvDesignTokens.safeInsetY, spacing.tvSafeY);
  assert.equal(tvDesignTokens.focusScale, 1.035);
});

test('reader defaults only use known regional font stacks, including inside book frames', () => {
  const css = renderDesignTokenStylesheet();
  for (const [region, glyphs] of Object.entries({ 'zh-CN': 'SC', 'zh-TW': 'TC', 'zh-HK': 'HK', 'ko-KR': 'KR', 'ja-JP': 'JP' })) {
    const stack = readerFontStack(region);
    assert.ok(stack.includes('Noto Serif CJK ' + glyphs));
    assert.ok(css.includes('--mm-font-reader: ' + stack + ';'));
  }
  assert.equal(readerFontStack('ja-JP; color: red'), typography.readerSerif.fontFamily);
});

test('generates dark, light, sepia CSS variable blocks with reduced-motion guard', () => {
  const darkVars = buildCssVariables('dark');
  const lightVars = buildCssVariables('light');
  const sepiaVars = buildCssVariables('sepia');

  assert.equal(darkVars['--mm-canvas'], '#0A0A0A');
  assert.equal(darkVars['--mm-bar-top'], '48px');
  assert.equal(darkVars['--mm-capsule-height'], '34px');
  assert.equal(darkVars['--mm-mini-player-height'], '58px');
  assert.equal(chrome.topBar, 48);
  assert.equal(chrome.brandCapsule, 34);
  assert.equal(lightVars['--mm-canvas'], '#F5F5F7');
  assert.equal(lightVars['--mm-btn-primary-bg'], '#1D1D1F');
  assert.equal(sepiaVars['--mm-surface-1'], '#F6F4EE');

  const css = renderDesignTokenStylesheet();
  assert.ok(css.includes('[data-theme="light"], [data-polarity="light"]'));
  assert.ok(css.includes('[data-theme="sepia"], [data-polarity="sepia"]'));
  assert.ok(css.includes('html[data-cjk="zh-TW"]'));
  assert.ok(css.includes('html[data-cjk="ja-JP"]'));
  assert.ok(css.includes('html[data-cjk="ko-KR"]'));
  assert.ok(css.includes('prefers-reduced-motion: reduce'));
  assert.equal(folioVectors.viewBox, '0 0 1024 1024');
  assert.ok(folioVectors.sheetsCompact.length > 100 && folioVectors.sheetsFull.length > 100);
});
test('all semantic workspace actions resolve to safe geometry and only navigation mirrors', () => {
  for (const id of workspaceIconIds) assert.equal(isIconName(id), true, id);
  for (const id of ['constructor', '__proto__', '<svg>', {}, null, undefined]) assert.equal(isIconName(id), false);
  for (const [id, icon] of Object.entries(icons)) {
    assert.equal(icon.viewBox, '0 0 24 24');
    assert.ok(icon.paths.length);
    for (const path of icon.paths) assert.match(path, /^[Mm][MmLlHhVvCcQqSsTtAaZz0-9., +\-]+$/);
    if (['play', 'pause', 'next', 'previous'].includes(id)) assert.ok(icon.filled);
    assert.equal(!!icon.rtlMirror, ['back', 'forward', 'external', 'arrow-left', 'arrow-right', 'external-link',
      'chevron-left', 'chevron-right', 'panel-left', 'panel-right', 'reply', 'reopen', 'list-tree'].includes(id), id);
  }
});

test('TV supplies the full type scale without inheriting desktop leading and the paper differs from its toolbar', () => {
  assert.deepEqual(Object.keys(typography.tv).sort(), Object.keys(typography).filter(name => name !== 'tv').sort());
  assert.deepEqual([typography.tv.heroDisplay.lineHeight, typography.tv.railHeading.lineHeight, typography.tv.cardTitle.lineHeight,
    typography.tv.bodyMd.lineHeight, typography.tv.buttonLabel.lineHeight], [1.06, 1.22, 1.3, 1.5, 1.15]);
  assert.equal(typography.tv.readerSerif.fontSizePx, 24);
  assert.equal(readingColors('sepia').paper, colors.sepia.surface1);
  assert.notEqual(readingColors('sepia').paper, buildCssVariables('sepia')['--mm-canvas']);
});

test('grid sizing observes viewport tiers, usable width, rail collapse and the 10-foot layout', () => {
  assert.deepEqual([639, 640, 1023, 1024, 1439, 1440].map(viewportClass),
    ['compact', 'medium', 'medium', 'expanded', 'expanded', 'wide']);
  assert.equal(mediaGrid(354, 'poster').columnWidth, 151);
  assert.equal(mediaGrid(354, 'landscape').columnWidth, 151);
  assert.equal(mediaGrid(354, 'landscape', { adjust: -1 }).columns, 1);
  assert.equal(mediaGrid(320, 'landscape').columns, 1);
  assert.equal(mediaGrid(365, 'banner').columnWidth, 325);
  assert.equal(mediaGrid(365, 'banner', { adjust: 1 }).columns, 2);
  assert.equal(mediaGrid(568, 'banner').columns, 2);
  assert.equal(mediaGrid(768, 'banner', { adjust: -1 }).columns, 1);
  assert.equal(mediaGrid(379, 'poster').columns, 2);
  assert.equal(mediaGrid(380, 'poster').columnWidth, 316 / 3);
  assert.equal(mediaGrid(380, 'poster', { indexRail: 48 }).indexRail, 0);
  assert.equal(mediaGrid(320, 'poster', { safeInsets: 90 }).columns, 1);
  assert.equal(mediaGrid(1279, 'poster', { pinned: true }).columns, 7);
  assert.equal(mediaGrid(1280, 'poster', { pinned: true }).columns, 5);
  assert.equal(mediaGrid(1280, 'poster', { pinned: true, adjust: 1 }).columns, 6);
  assert.equal(mediaGrid(1440, 'poster').columns, 8);
  for (const width of [390, 820, 1280, 1440, 1920]) {
    const [large, medium, small] = ([-1, 0, 1] as const).map(adjust => mediaGrid(width, 'poster', { adjust }).columns);
    assert.ok(large! < medium! && medium! < small!, `distinct poster card sizes at ${width}px: ${large}/${medium}/${small}`);
  }
  assert.deepEqual((['poster', 'landscape', 'square'] as const).map(shape =>
    mediaGrid(1920, shape, { television: true, adjust: -1 }).columns), [6, 4, 5]);
});

test('library tiles fill every row and keep the original reading order at each breakpoint', () => {
  assert.deepEqual(tileColumns(0, 1440), []);
  assert.deepEqual(tileColumns(6, 1440), [6, 6, 6, 6, 6, 6]);
  assert.deepEqual(tileColumns(7, 1440), [4, 4, 4, 4, 3, 3, 3]);
  assert.deepEqual(tileColumns(5, 820), [3, 3, 3, 2, 2]);
  assert.deepEqual(tileColumns(3, 354), [2, 2, 1]);
  assert.deepEqual(tileColumns(6, 1920, true), [3, 3, 3, 3, 3, 3]);
});
