// A Blu-ray presentation graphics stream with two white rectangles separated by a clear display.
export function presentationGraphics({ x = 300, y = 216 } = {}) {
  const u16 = value => [value >> 8, value & 255];
  const segments = [];
  function segment(time, type, body = []) {
    const header = Buffer.alloc(13);
    header.write('PG');
    header.writeUInt32BE(time * 90, 2);
    header.writeUInt32BE(time * 90, 6);
    header[10] = type;
    header.writeUInt16BE(body.length, 11);
    segments.push(header, Buffer.from(body));
  }
  const width = 120, height = 48;
  const rle = Array.from({ length: height }, () => [...Array(width).fill(1), 0, 0]).flat();
  for (const [number, time] of [0, 6000, 9000, 15000].entries()) {
    const visible = number % 2 === 0;
    segment(time, 0x16, [...u16(720), ...u16(480), 0x20, ...u16(number), visible ? 0x80 : 0, 0, 0,
      visible ? 1 : 0, ...(visible ? [0, 0, 0, 0, ...u16(x), ...u16(y)] : [])]);
    if (visible) {
      segment(time, 0x17, [1, 0, ...u16(x), ...u16(y), ...u16(width), ...u16(height)]);
      segment(time, 0x14, [0, 0, 0, 16, 128, 128, 0, 1, 235, 128, 128, 255]);
      segment(time, 0x15, [0, 0, 0, 0xc0, 0, ...u16(rle.length + 4), ...u16(width), ...u16(height), ...rle]);
    }
    segment(time, 0x80);
  }
  return Buffer.concat(segments);
}
