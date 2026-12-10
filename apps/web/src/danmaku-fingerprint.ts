// RFC 1321. Web Crypto does not implement MD5. Only the matching fingerprint uses this digest.
const shifts = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const constants = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000));
export const prefixBytes = 16 * 1024 * 1024;

export async function mediaFingerprint(file: Blob) {
  const bytes = new Uint8Array(await file.slice(0, prefixBytes).arrayBuffer());
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const input = new DataView(padded.buffer);
  input.setUint32(padded.length - 8, bytes.length * 8, true);
  const state = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
  const words = new Int32Array(16);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = input.getInt32(offset + 4 * i, true);
    let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!;
    for (let i = 0; i < 64; i++) {
      let mixing: number, word: number;
      if (i < 16) { mixing = (b & c) | (~b & d); word = i; }
      else if (i < 32) { mixing = (d & b) | (~d & c); word = (5 * i + 1) % 16; }
      else if (i < 48) { mixing = b ^ c ^ d; word = (3 * i + 5) % 16; }
      else { mixing = c ^ (b | ~d); word = (7 * i) % 16; }
      const sum = (a + mixing + constants[i]! + words[word]!) | 0;
      const shift = shifts[(i >> 4) * 4 + i % 4]!;
      a = d;
      d = c;
      c = b;
      b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
    }
    state[0] = state[0]! + a;
    state[1] = state[1]! + b;
    state[2] = state[2]! + c;
    state[3] = state[3]! + d;
  }
  const digest = new DataView(new ArrayBuffer(16));
  state.forEach((value, i) => digest.setInt32(4 * i, value, true));
  return Array.from(new Uint8Array(digest.buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}
