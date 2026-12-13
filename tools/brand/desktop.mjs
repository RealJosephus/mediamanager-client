// Windows and macOS both support PNG payloads, with different directories
// and byte order. Keep the optically adjusted small sizes in the ICO.
export function ico(images) {
  const directory = Buffer.alloc(6 + images.size * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(images.size, 4);
  let entry = 6;
  let offset = directory.length;
  for (const [size, png] of images) {
    directory[entry] = directory[entry + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
    entry += 16;
  }
  return Buffer.concat([directory, ...images.values()]);
}

export function icns(render) {
  const sizes = {
    icp4: 16, icp5: 32, icp6: 64, ic07: 128, ic08: 256, ic09: 512, ic10: 1024,
    ic11: 32, ic12: 64, ic13: 256, ic14: 512,
  };
  function chunk(type, data) {
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([header, data]);
  }
  const images = new Map([...new Set(Object.values(sizes))].map(size => [size, render(size)]));
  return chunk('icns', Buffer.concat(Object.entries(sizes).map(([type, size]) => chunk(type, images.get(size)))));
}
