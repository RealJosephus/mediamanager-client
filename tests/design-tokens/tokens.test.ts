import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCssVariables, colors, contrastRatio, renderDesignTokenStylesheet, rounded, spacing, tvDesignTokens, typography,
} from '../../packages/design-tokens/src/index.ts';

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

test('generates dark, light, sepia CSS variable blocks with reduced-motion guard', () => {
  const darkVars = buildCssVariables('dark');
  const lightVars = buildCssVariables('light');
  const sepiaVars = buildCssVariables('sepia');

  assert.equal(darkVars['--mm-canvas'], '#0A0A0A');
  assert.equal(lightVars['--mm-canvas'], '#F5F5F7');
  assert.equal(sepiaVars['--mm-surface-1'], '#F6F4EE');

  const css = renderDesignTokenStylesheet();
  assert.ok(css.includes('[data-theme="light"]'));
  assert.ok(css.includes('[data-theme="sepia"]'));
  assert.ok(css.includes('prefers-reduced-motion: reduce'));
});
