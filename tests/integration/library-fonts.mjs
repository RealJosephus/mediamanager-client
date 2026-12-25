import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readFallbackSubtitleFonts, readSubtitleFontFaces } from '../../packages/libmedia-custom/src/subtitle-fonts.ts';

export async function verifyFallbackFonts(t, { source, stream, media, root, read, write }) {
  const name = 'Résumé for captions.ttf', folder = '.subtitle-fonts';
  const font = await readFile('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
  await mkdir(join(media, folder), { recursive: true });
  await writeFile(join(media, folder, name), font);
  const original = await read();
  const configured = { ...original, FallbackFontPath: join(root, folder) };
  try {
    await write({ ...configured, EnableFallbackFont: false });
    assert.deepEqual(await source.subtitleFonts(stream.id), []);
    await write({ ...configured, EnableFallbackFont: true });
    assert.deepEqual(await source.subtitleFonts('a different session'), []);
    const list = await source.subtitleFonts(stream.id);
    assert.equal(list.length, 1);
    assert.equal(list[0].size, font.length);
    assert.equal(decodeURIComponent(new URL(list[0].url).pathname).split('/').pop(), name);
    const files = await readFallbackSubtitleFonts([], async () => list, t.signal);
    assert.equal(files.length, 1);
    assert.equal(Buffer.compare(font, files[0]), 0);
    assert.ok(readSubtitleFontFaces(files[0])[0].names.includes('DejaVu Sans'));
  } finally { await write(original); }
  const restored = await read();
  assert.equal(restored.FallbackFontPath, original.FallbackFontPath);
  assert.equal(restored.EnableFallbackFont, original.EnableFallbackFont);
}
