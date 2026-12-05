import { english } from '../packages/i18n/src/en.ts';

const strings = {
  playback_controls_closed: english.player.controlsClosed,
  playback_reopen: english.player.reopen,
  playback_close: english.common.close,
};
const xml = Object.entries(strings).map(([name, text]) => {
  const value = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll("'", "\\'");
  return `  <string name="${name}">${value}</string>`;
});
process.stdout.write(['<resources>', ...xml, '</resources>', ''].join('\n'));
