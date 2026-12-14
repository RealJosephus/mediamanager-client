import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { english } from '../packages/i18n/src/en.ts';
import { localeLoaders } from '../packages/i18n/src/locales.ts';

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

function resources({ player, common, home }) {
  const strings = {
    playback_local_media: home.localMedia,
    playback_controls_closed: player.controlsClosed,
    playback_reopen: player.reopen,
    playback_close: common.close,
  };
  const lines = Object.entries(strings).map(([name, text]) =>
    `  <string name="${name}">${escapeAndroidXml(text)}</string>`);
  return ['<resources>', ...lines, '</resources>', ''].join('\n');
}

const root = process.argv[2];
if (!root) process.stdout.write(resources(english));
else {
  async function save(suffix, messages) {
    const directory = join(root, 'values' + suffix);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'playback-strings.xml'), resources(messages));
  }
  await save('', english);
  for (const [locale, load] of Object.entries(localeLoaders)) {
    const [language, region] = locale.split('-');
    const qualifier = language === 'he' ? 'iw' : language;
    const regional = language === 'en' || (language === 'zh' && region !== 'CN');
    await save('-' + qualifier + (regional ? '-r' + region : ''), (await load()).default);
  }
}
