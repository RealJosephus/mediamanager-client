import { english } from '../packages/i18n/src/en.ts';

const strings = {
  playback_controls_closed: english.player.controlsClosed,
  playback_reopen: english.player.reopen,
  playback_close: english.common.close,
};
function escapeAndroidXml(text) {
  return text
    .replaceAll('\\', '\\\\')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '\\"')
    .replaceAll("'", "\\'")
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')
    .replace(/^([@?])/, '\\$1');
}

const xml = Object.entries(strings).map(([name, text]) => {
  return `  <string name="${name}">${escapeAndroidXml(text)}</string>`;
});
process.stdout.write(['<resources>', ...xml, '</resources>', ''].join('\n'));
