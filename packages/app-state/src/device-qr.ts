import encodeQR from 'qr';

// Use a bilevel PNG on both TV platforms. The login URL never leaves the
// device to be rasterized and no animated image decoder is required.
export function pairingImage(url: string) {
  if (!url || url.length > 1024 || /[^\x21-\x7e]/.test(url)) throw Error('Invalid pairing URL');
  return qrImage(url);
}

export function externalLinkImage(url: string) {
  if (!url || url.length > 2048 || /[^\x21-\x7e]/.test(url)) return;
  return qrImage(url);
}

function qrImage(url: string) {
  const matrix = encodeQR(url, 'raw', { border: 4, ecc: 'medium',
    textEncoder: value => Uint8Array.from(value, char => char.charCodeAt(0)) });
  const scale = Math.max(3, Math.floor(480 / matrix.length));
  const width = matrix.length * scale;
  const stride = 1 + Math.ceil(width / 8);
  const pixels = new Uint8Array(width * stride);
  let a = 1, b = 0;
  for (let y = 0; y < width; y++) {
    const row = matrix[Math.floor(y / scale)]!;
    for (let x = 0; x < width; x++) {
      if (!row[Math.floor(x / scale)]) {
        const offset = y * stride + 1 + (x >> 3);
        pixels[offset] = pixels[offset]! | (128 >> (x & 7));
      }
    }
  }
  for (const byte of pixels) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  const bytes = [137, 80, 78, 71, 13, 10, 26, 10];
  const word = (n: number) => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255];
  function chunk(name: string, data: number[]) {
    bytes.push(...word(data.length));
    let crc = -1;
    for (const value of [...Array.from(name, char => char.charCodeAt(0)), ...data]) {
      bytes.push(value);
      crc ^= value;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    bytes.push(...word(~crc));
  }
  chunk('IHDR', [...word(width), ...word(width), 1, 0, 0, 0, 0]);
  // A version 40 QR with four quiet modules and a scale of three is
  // 555 pixels wide. Its packed rows still fit one DEFLATE block.
  const length = pixels.length;
  chunk('IDAT', [120, 1, 1, length & 255, length >>> 8, ~length & 255, ~length >>> 8 & 255, ...pixels, ...word(b << 16 | a)]);
  chunk('IEND', []);
  return new Uint8Array(bytes);
}
