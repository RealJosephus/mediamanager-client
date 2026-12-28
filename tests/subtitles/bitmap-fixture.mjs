import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

export const dvdPalette = '000000,ffffff,c0c0c0,808080,404040,ff0000,00ff00,0000ff,ffff00,ff00ff,00ffff,800000,008000,000080,808000,800080';

export async function writeBilingualVobSub(english, french, idx, sub) {
  execFileSync('ffmpeg', ['-v', 'fatal', '-fix_sub_duration', '-i', english, '-itsoffset', '3', '-fix_sub_duration', '-i', french,
    '-map', '0:s', '-map', '1:s', '-c:s', 'dvdsub', '-palette', dvdPalette, '-packetsize', '2048', '-f', 'vob', sub]);
  const { packets } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 's', '-show_packets',
    '-show_entries', 'packet=stream_index,pos', '-of', 'json', sub]));
  const lines = ['# VobSub index file, v7 (do not modify this line!)', 'size: 720x480', 'palette: ' + dvdPalette, 'langidx: 0'];
  for (const [index, language] of ['en', 'fr'].entries()) {
    lines.push('id: ' + language + ', index: ' + index);
    if (language === 'fr') lines.push('alt: Commentaire du r\u00e9alisateur');
    for (const [i, packet] of packets.filter(packet => packet.stream_index === index).entries()) {
      const sector = Math.floor(Number(packet.pos) / 2048) * 2048;
      if (language === 'fr') lines.push(i ? 'delay: -00:00:01:000' : 'delay: +00:00:03:000');
      const second = String(i * 9 + (language === 'fr' && i ? 1 : 0)).padStart(2, '0');
      lines.push('timestamp: 00:00:' + second + ':000, filepos: ' + sector.toString(16).padStart(9, '0'));
    }
  }
  await writeFile(idx, lines.join('\r\n') + '\r\n');
}

// A Blu-ray presentation graphics stream with two white rectangles separated by a clear display.
export function presentationGraphics({ x = 300, y = 216, cycles = 1, frame = false } = {}) {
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
  const width = frame ? 600 : 120, height = frame ? 256 : 48;
  const rle = Array.from({ length: height }, (_, row) => {
    if (!frame) return [...Array(width).fill(1), 0, 0];
    if (row < 6 || row >= height - 6) return [0, ...u16(0xc000 | width), 1, 0, 0];
    return [0, 0x86, 1, 0, ...u16(0x4000 | (width - 12)), 0, 0x86, 1, 0, 0];
  }).flat();
  for (let number = 0; number < 4 * cycles; number++) {
    const time = Math.floor(number / 2) * 9000 + number % 2 * 6000;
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
