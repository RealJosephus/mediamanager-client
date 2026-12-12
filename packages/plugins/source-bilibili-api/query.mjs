// WBI signs an ASCII query with keys from the current navigation response.
// MD5 is required by the wire format and is never used for password storage.
const rotations = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const constants = Array.from({ length: 64 }, (_, n) => Math.floor(Math.abs(Math.sin(n + 1)) * 4294967296));
function checksum(text) {
  const size = Math.ceil((text.length + 9) / 64) * 64;
  const bytes = new Uint8Array(size);
  const words = new DataView(bytes.buffer);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  bytes[text.length] = 128;
  words.setUint32(size - 8, text.length * 8, true);
  let hash = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let offset = 0; offset < size; offset += 64) {
    let [a, b, c, d] = hash;
    for (let i = 0; i < 64; i++) {
      const group = i >> 4;
      const shift = rotations[group * 4 + i % 4];
      const index = [i, i * 5 + 1, i * 3 + 5, i * 7][group] % 16;
      const mix = [(b & c) | (~b & d), (d & b) | (~d & c), b ^ c ^ d, c ^ (b | ~d)][group];
      const sum = (a + mix + constants[i] + words.getUint32(offset + index * 4, true)) | 0;
      [a, b, c, d] = [d, (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0, b, c];
    }
    hash = [a, b, c, d].map((x, i) => (hash[i] + x) | 0);
  }
  for (let i = 0; i < 4; i++) words.setUint32(i * 4, hash[i], true);
  return Array.from(bytes.subarray(0, 16), n => n.toString(16).padStart(2, '0')).join('');
}

export function queryKey(images) {
  const parts = [images?.img_url, images?.sub_url].map(url => /\/([0-9a-f]{32})\.\w+(?:\?|$)/i.exec(url)?.[1]);
  if (!parts.every(Boolean)) throw Error('response');
  const key = parts.join('');
  return [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13].map(i => key[i]).join('');
}

export function signedQuery(key, params, now = Date.now()) {
  const values = { ...params, wts: Math.floor(now / 1000) };
  const query = Object.keys(values).sort().map(name => name + '='
    + encodeURIComponent(String(values[name]).replace(/[!'()*]/g, ''))).join('&');
  return query + '&w_rid=' + checksum(query + key);
}
