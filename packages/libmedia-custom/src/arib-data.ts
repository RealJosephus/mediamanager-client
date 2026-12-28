import { demuxDatagroup, type ARIBB24CaptionData } from 'aribb24.js/broadcast';

const invalid = () => Error('Invalid B24 subtitle data group');

function checkLink(bytes: Uint8Array) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = (crc << 1 ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  if (crc) throw invalid();
}

function checkUnits(body: Uint8Array, management: boolean) {
  const size = (at: number) => body[at]! * 65536 + body[at + 1]! * 256 + body[at + 2]!;
  const tmd = body[0]! >> 6;
  let at = tmd === 2 || !management && tmd === 1 ? 6 : 1;
  if (management) {
    const count = body[at++]!;
    const seen = new Set<number>();
    if (!count || count > 8) throw invalid();
    for (let i = 0; i < count; i++) {
      const field = body[at++]!, mode = field & 15;
      if (seen.has(field >> 5)) throw invalid();
      seen.add(field >> 5);
      if (mode >= 12 && mode <= 14) at++;
      at += 4;
    }
  }
  if (size(at) + at + 3 !== body.length) throw invalid();
  at += 3;
  let units = 0, text = 0;
  while (at < body.length) {
    if (at + 5 > body.length || body[at] !== 0x1f || ++units > 1024) throw invalid();
    const length = size(at + 2);
    if (body[at + 1] === 0x20 && (text += length) > 32768) throw invalid();
    at += 5 + length;
    if (at > body.length) throw invalid();
  }
}

/** Linked units may split a glyph or a multibyte character. Verify the
 * individual envelopes and remove their CRCs before parsing any text. */
export function captionGroup(input: Uint8Array): ARIBB24CaptionData {
  if (input.length < 8 || input.length > 1024 * 1024) throw invalid();
  const id = input[0]!, last = input[2]!, tag = (id >> 2) & 31;
  if (tag > 8 || input.length < 8 * (last + 1)) throw invalid();
  const group = new Uint8Array(input.length - 7 * last);
  let at = 0;
  for (let i = 0; i <= last; i++) {
    const length = input[at + 3]! * 256 + input[at + 4]!;
    if (input[at] !== id || input[at + 1] !== i || input[at + 2] !== last
      || !length || at + 7 + length > input.length) throw invalid();
    checkLink(input.subarray(at, at + length + 7));
    group.set(input.subarray(at + 5, at + 5 + length), 5 + at - i * 7);
    at += length + 7;
  }
  if (at !== input.length) throw invalid();
  checkUnits(group.subarray(5, -2), !tag);
  // The parser consumes the complete data-unit loop. The enclosing length
  // is per transmission link, not an upper bound on the reassembled body.
  group[0] = id;
  group[3] = (group.length - 7) >> 8;
  group[4] = group.length - 7;
  const caption = demuxDatagroup(group);
  if (!caption) throw invalid();
  return caption;
}

/** Limit downloaded glyph storage independently of the decoded screen. */
export function downloadedGlyphs(caption: ARIBB24CaptionData) {
  let bytes = 0;
  for (const unit of caption.units) {
    if (unit.tag !== 'DRCS') continue;
    const data = unit.data;
    let at = 1;
    for (let i = 0; i < data[0]!; i++) {
      const count = data[at + 2]!;
      if (!count || (unit.bytes === 1 && (data[at]! < 0x41 || data[at]! > 0x4f))) throw invalid();
      at += 3;
      for (let j = 0; j < count; j++) {
        const mode = data[at]! & 15;
        if (at + 4 > data.length || mode > 1) throw invalid();
        const depth = Math.log2(data[at + 1]! + 2), area = data[at + 2]! * data[at + 3]!;
        if (!area || !Number.isInteger(depth) || depth > 3 || area * depth % 8) throw invalid();
        at += 4 + area * depth / 8;
        if (at > data.length) throw invalid();
      }
    }
    if (at !== data.length) throw invalid();
    bytes += at;
  }
  return bytes;
}
