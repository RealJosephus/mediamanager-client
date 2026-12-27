import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readFallbackSubtitleFonts, readSubtitleFontFaces } from '../../packages/libmedia-custom/src/subtitle-fonts.ts';

const fontPath = '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf', fileName = 'Edition Serif.ttf';
export const editionFontArgs = ['-attach', fontPath, '-metadata:s:t:0', 'filename=' + fileName,
  '-metadata:s:t:0', 'mimetype=application/x-truetype-font'];

// Inspect the viewer's actual playback response. Item details from the account
// managing the edition group do not establish which URL the viewer received.
export function observeEditionFonts() {
  let latest;
  return {
    observe(request, { PlaySessionId, MediaSources }) {
      latest = { id: PlaySessionId, sources: MediaSources, authorization: new Headers(request.headers).get('Authorization') };
    },
    async verify(t, { source, types, settings, itemId, sourceIds: [plainId, attachedId] }) {
      const prepare = async mediaSourceId => {
        const stream = await source.prepare(itemId, 0, types, true, { mediaSourceId });
        assert.equal(stream.mediaSourceId, mediaSourceId);
        assert.equal(latest.id, stream.id);
        const selected = latest.sources.find(row => row.Id === mediaSourceId);
        assert.ok(selected);
        return { stream, attachments: selected.MediaAttachments ?? [] };
      };
      const { stream, attachments } = await prepare(attachedId);
      try {
        const font = attachments.find(entry => (entry.FileName ?? entry.Filename) === fileName);
        assert.ok(font, 'The MKV playback response must advertise the attached face');
        assert.equal(font.Index, 4);
        const advertised = new URL(font.DeliveryUrl, stream.url);
        assert.equal(advertised.origin, new URL(stream.url).origin);
        const path = advertised.pathname.split('/');
        assert.deepEqual(path.slice(-2), ['Attachments', '4']);
        const id = value => value.replaceAll('-', '').toLowerCase();
        assert.equal(id(path.at(-3)), id(attachedId));
        assert.equal(id(path.at(-4)), id(itemId));
        const check = entry => {
          assert.equal(entry.attachment, true);
          assert.equal(entry.fileName, fileName);
          const url = new URL(entry.url);
          assert.equal(url.origin, advertised.origin);
          assert.equal(url.pathname, advertised.pathname);
          const token = url.searchParams.get('ApiKey');
          assert.ok(token && latest.authorization.includes('Token="' + token + '"'), 'Use the playback viewer credential');
        };
        await verifyFallbackFonts(t, { ...settings, source, stream, check });
      } finally { await source.update(stream.id, 'stop', 0, true); }
      assert.equal((await source.subtitleFonts(stream.id)).length, 0);

      const plain = await prepare(plainId);
      try {
        assert.equal(plain.attachments.length, 0);
        assert.equal((await source.subtitleFonts(plain.stream.id)).some(entry => entry.attachment), false);
        assert.equal((await source.subtitleFonts(stream.id)).length, 0);
      } finally { await source.update(plain.stream.id, 'stop', 0, true); }
    },
  };
}

export async function verifyFallbackFonts(t, { source, stream, media, root, read, write, check }) {
  const name = 'Résumé for captions.ttf', folder = '.subtitle-fonts';
  const font = await readFile('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
  await mkdir(join(media, folder), { recursive: true });
  await writeFile(join(media, folder, name), font);
  const original = await read();
  const configured = { ...original, FallbackFontPath: join(root, folder) };
  const attached = check && await readFile(fontPath);
  const verify = async fallback => {
    const unrelated = await source.subtitleFonts('a different session');
    assert.ok(Array.isArray(unrelated) && unrelated.length === 0);
    const list = await source.subtitleFonts(stream.id);
    assert.ok(Array.isArray(list));
    assert.equal(list.length, (attached ? 1 : 0) + (fallback ? 1 : 0));
    if (attached) {
      check(list[0]);
      if (list[0].size !== undefined) assert.equal(list[0].size, attached.length);
    }
    if (fallback) {
      const entry = list.at(-1);
      assert.equal(entry.attachment, undefined);
      assert.equal(entry.size, font.length);
      assert.equal(decodeURIComponent(new URL(entry.url).pathname).split('/').pop(), name);
    }
    const files = await readFallbackSubtitleFonts([], async () => list, t.signal);
    assert.equal(files.length, list.length);
    if (attached) {
      assert.equal(Buffer.compare(attached, files[0]), 0);
      assert.ok(readSubtitleFontFaces(files[0])[0].names.includes('DejaVu Serif'));
    }
    if (fallback) {
      assert.equal(Buffer.compare(font, files.at(-1)), 0);
      assert.ok(readSubtitleFontFaces(files.at(-1))[0].names.includes('DejaVu Sans'));
    }
  };
  try {
    await write({ ...configured, EnableFallbackFont: false });
    await verify(false);
    await write({ ...configured, EnableFallbackFont: true });
    await verify(true);
  } finally { await write(original); }
  const restored = await read();
  assert.equal(restored.FallbackFontPath, original.FallbackFontPath);
  assert.equal(restored.EnableFallbackFont, original.EnableFallbackFont);
}
