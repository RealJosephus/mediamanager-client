import assert from 'node:assert/strict';
import test from 'node:test';
import { readSubtitleFontFaces } from '../../packages/libmedia-custom/src/subtitle-fonts.ts';

function collection(version = 1) {
  const bytes = Buffer.alloc(512);
  bytes.write('ttcf');
  bytes.writeUInt32BE(version * 0x10000, 4);
  bytes.writeUInt32BE(2, 8);
  bytes.writeUInt32BE(32, 12);
  bytes.writeUInt32BE(96, 16);
  for (const [i, at] of [32, 96].entries()) {
    bytes.writeUInt32BE(i ? 0x4f54544f : 0x10000, at);
    bytes.writeUInt16BE(3, at + 4);
    const os2 = 256 + i * 64;
    for (const [j, [tag, offset, length]] of ([['name', 180, 34], ['OS/2', os2, 64], ['head', 390, 54]] as const).entries()) {
      const record = at + 12 + j * 16;
      bytes.write(tag, record);
      bytes.writeUInt32BE(offset, record + 8);
      bytes.writeUInt32BE(length, record + 12);
    }
    bytes.writeUInt16BE(4, os2);
    bytes.writeUInt16BE(i ? 700 : 400, os2 + 4);
    bytes.writeUInt16BE(i ? 0x201 : 0, os2 + 62);
  }
  bytes.writeUInt16BE(1, 182);
  bytes.writeUInt16BE(18, 184);
  bytes.writeUInt16BE(3, 186);
  bytes.writeUInt16BE(1, 188);
  bytes.writeUInt16BE(0x409, 190);
  bytes.writeUInt16BE(16, 192);
  bytes.writeUInt16BE(16, 194);
  Buffer.from('Test CJK', 'utf16le').swap16().copy(bytes, 198);
  return bytes;
}

for (const version of [1, 2]) {
  test(`TTC v${version} shares tables and reconstructs independently selectable fonts`, () => {
    const source = Buffer.concat([Buffer.alloc(7), collection(version)]).subarray(7);
    const faces = readSubtitleFontFaces(source);
    assert.deepEqual(faces.map(({ names, weight, style }) => [names, weight, style]),
      [[['Test CJK'], '400', 'normal'], [['Test CJK'], '700', 'oblique']]);
    for (const face of faces) {
      const [single] = readSubtitleFontFaces(face.bytes);
      assert.deepEqual(single?.names, face.names);
      assert.equal(single?.weight, face.weight);
      const view = new DataView(face.bytes.buffer);
      let sum = 0;
      for (let at = 0; at < view.byteLength; at += 4) sum = (sum + view.getUint32(at)) >>> 0;
      assert.equal(sum, 0xb1b0afba);
    }
  });
}

test('rejects invalid collection counts, face offsets and name strings outside their table', () => {
  for (const [at, value] of [[8, 0xffffffff], [12, 0xffffffff], [52, 0xffffffff]] as const) {
    const input = collection();
    input.writeUInt32BE(value, at);
    assert.throws(() => readSubtitleFontFaces(input), RangeError);
  }
  const input = collection();
  input.writeUInt16BE(100, 196);
  assert.throws(() => readSubtitleFontFaces(input), RangeError);
});
