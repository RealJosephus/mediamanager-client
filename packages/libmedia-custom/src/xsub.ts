// AVI indexes XSUB by sample ordinal. Each display carries two absolute
// [hh:mm:ss.mmm-hh:mm:ss.mmm] positions on the movie clock.
export function xsubTiming(data: Uint8Array) {
  function timestamp(at: number) {
    if (data[at + 2] !== 58 || data[at + 5] !== 58 || data[at + 8] !== 46) throw Error('Invalid XSUB timestamp');
    function digits(offset: number, count: number) {
      let n = 0;
      for (let i = 0; i < count; i++) {
        const c = data[at + offset + i]! - 48;
        if (!(c >= 0 && c <= 9)) throw Error('Invalid XSUB timestamp');
        n = n * 10 + c;
      }
      return n;
    }
    const minutes = digits(3, 2), seconds = digits(6, 2);
    if (minutes > 59 || seconds > 59) throw Error('Invalid XSUB timestamp');
    return ((digits(0, 2) * 60 + minutes) * 60 + seconds) * 1000 + digits(9, 3);
  }
  if (data[0] !== 91 || data[13] !== 45 || data[26] !== 93) throw Error('Invalid XSUB timestamp');
  const time = timestamp(1), duration = timestamp(14) - time;
  if (duration <= 0) throw Error('Invalid XSUB duration');
  return { time, duration };
}

/** Decode the bounded subtitle rectangle, cropping transparent margins and
 * the encoder's optional padding outside the original AVI canvas. */
export function xsubFrame(header: Uint8Array, data: Uint8Array) {
  if (header.length !== 12 || header[0] !== 68 || header[1] !== 88 || header[2] !== 83 ||
    (header[3] !== 65 && header[3] !== 66)) throw Error('Invalid XSUB codec header');
  const canvas = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const screenWidth = canvas.getUint32(4, true), screenHeight = canvas.getUint32(8, true);
  const alpha = header[3] === 65;
  const start = alpha ? 57 : 53;
  if (data.length < start) throw Error('Incomplete XSUB header');
  xsubTiming(data);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = view.getUint16(27, true), height = view.getUint16(29, true);
  const x = view.getUint16(31, true), y = view.getUint16(33, true);
  if (!width || !height || !screenWidth || !screenHeight || screenWidth > 65535 || screenHeight > 65535 ||
    width * height > 16 * 1024 * 1024 || x >= screenWidth || y >= screenHeight) throw Error('Invalid XSUB dimensions');
  if (data.length < start + height) throw Error('Incomplete XSUB scanlines');
  const palette = new Uint8ClampedArray(16);
  for (let i = 0; i < 4; i++) {
    palette.set(data.subarray(41 + 3 * i, 44 + 3 * i), i * 4);
    palette[4 * i + 3] = alpha ? data[53 + i]! : i ? 255 : 0;
  }
  // Both views have the same native byte order. The canvas receives straight
  // RGBA including partial alpha, with no colour loss from premultiplication.
  const colours = new Uint32Array(palette.buffer);
  const stride = Math.min(width, screenWidth - x), limit = Math.min(height, screenHeight - y);
  const pixels = new Uint32Array(stride * limit);
  let left = stride, top = limit, right = 0, bottom = 0;
  let at = start * 2;
  const nibble = () => {
    const byte = data[at >> 1];
    if (byte === undefined) throw Error('Incomplete XSUB colour run');
    return at++ & 1 ? byte & 15 : byte >> 4;
  };
  // Each field stores every other row, starting with row zero. The field
  // offset in older DivX files can be wrong, so follow the byte-aligned rows.
  for (let field = 0; field < 2; field++) {
    for (let row = field; row < height; row += 2) {
      let column = 0;
      while (column < width) {
        let code = nibble();
        if (code < 4) {
          code = code * 16 + nibble();
          if (code < 16) {
            code = code * 16 + nibble();
            if (code < 64) code = code * 16 + nibble();
          }
        }
        const colour = code & 3, end = Math.min(width, column + (code >> 2 || width));
        const visible = Math.min(end, stride);
        if (row < limit && visible > column && palette[colour * 4 + 3]) {
          pixels.fill(colours[colour]!, row * stride + column, row * stride + visible);
          left = Math.min(left, column);
          right = Math.max(right, visible);
          top = Math.min(top, row);
          bottom = row >= bottom ? row + 1 : bottom;
        }
        column = end;
      }
      at += at & 1;
    }
  }
  if (right <= left || bottom <= top) return;
  const bounds = { x: x + left, y: y + top, width: right - left, height: bottom - top };
  let cropped = pixels;
  if (left || top || right !== stride || bottom !== limit) {
    cropped = new Uint32Array(bounds.width * bounds.height);
    for (let row = top; row < bottom; row++)
      cropped.set(pixels.subarray(row * stride + left, row * stride + right), (row - top) * bounds.width);
  }
  return {
    screenWidth, screenHeight, offsetX: bounds.x, offsetY: bounds.y, bounds,
    imageData: { width: bounds.width, height: bounds.height, data: new Uint8ClampedArray(cropped.buffer) },
  };
}
