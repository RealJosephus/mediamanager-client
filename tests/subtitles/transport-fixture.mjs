import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { deflateSync, crc32 } from 'node:zlib';

const u16 = n => [n >>> 8 & 255, n & 255];
const u24 = n => [n >>> 16 & 255, ...u16(n)];
const u32 = n => [n >>> 24, ...u24(n)];
export function b24Group(id, data, link = 0, last = 0) {
  const part = Uint8Array.from([id, link, last, ...u16(data.length), ...data, 0, 0]);
  let crc = 0;
  for (const byte of part.subarray(0, -2)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = (crc << 1 ^ (crc & 0x8000 ? 0x1021 : 0)) & 65535;
  }
  part.set(u16(crc), part.length - 2);
  return part;
}
const unit = (kind, bytes) => [0x1f, kind, ...u24(bytes.length), ...bytes];
export const b24Statement = (tag, data, images = []) => {
  const units = [...unit(0x20, data), ...images.flatMap(image => unit(0x35, image))];
  return b24Group((tag + 1) << 2, [0x3f, ...u24(units.length), ...units]);
};

// A broadcast colour-indexed PNG has no PLTE. Its red and transparent
// entries come from the B24 palette, not a local browser colour table.
export function bitmap() {
  const chunk = (name, data) => {
    const bytes = Buffer.from([...Buffer.from(name), ...data]);
    return [...u32(data.length), ...bytes, ...u32(crc32(bytes))];
  };
  const mask = [];
  for (let y = 0; y < 16; y++) mask.push(0, ...Array(12).fill(1), ...Array(4).fill(8), ...Array(12).fill(1));
  return [...u16(440), ...u16(452), 0, 137, 80, 78, 71, 13, 10, 26, 10,
    ...chunk('IHDR', [...u32(28), ...u32(16), 8, 3, 0, 0, 0]), ...chunk('IDAT', deflateSync(Buffer.from(mask))),
    ...chunk('IEND', [])];
}

const drcs = unit(0x30, [1, 0x41, 0x21, 1, 0, 0, 8, 8, 255, 129, 165, 165, 129, 189, 129, 255]);
export const management = b24Group(0, [0x3f, 2, 0x10, ...Buffer.from('jpn'), 0x80,
  0x70, ...Buffer.from('por'), 0x84, ...u24(drcs.length), ...drcs]);
const japanese = b24Statement(0, [0x0c, 0x1c, 0x47, 0x48, 0x82, 0x1b, 0x28, 0x20, 0x41, 0x21,
  0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c], [bitmap()]);
const clear = b24Statement(0, [0x0c]);
const portuguese = b24Statement(3, Buffer.from('\f\x1c\x47\x48\u0086Ol\u00e1\u009d \x54\f'));

function insertStream(packet, descriptors, video = false) {
  const start = 5 + packet[4];
  assert.equal(packet[start], 2);
  const length = packet.readUInt16BE(start + 1) & 4095;
  const stream = Buffer.from(video ? descriptors : [6, 0xe1, 0x20, 0xf0, descriptors.length, ...descriptors]);
  if (video) {
    const entry = start + 12 + (packet.readUInt16BE(start + 10) & 4095);
    assert.equal(packet[entry], 0x1b);
    const previous = packet.readUInt16BE(entry + 3) & 4095;
    assert.equal(entry + 5 + previous, start + length - 1);
    packet.writeUInt16BE(0xf000 | (previous + stream.length), entry + 3);
  }
  const end = start + length - 1 + stream.length;
  assert.ok(end + 4 <= packet.length);
  stream.copy(packet, start + length - 1);
  packet.writeUInt16BE(0xb000 | (length + stream.length), start + 1);
  let crc = 0xffffffff;
  for (const byte of packet.subarray(start, end)) {
    crc ^= byte << 24;
    for (let i = 0; i < 8; i++) crc = crc << 1 ^ (crc < 0 ? 0x04c11db7 : 0);
  }
  packet.writeUInt32BE(crc >>> 0, end);
}

/** Multiplex one private PID into actual H.264 with 90 kHz presentation
 * clocks. Exercise adaptation fields and captions spanning TS packets. */
export function transportStream(descriptors, events) {
  const video = execFileSync('ffmpeg', ['-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=12:d=12',
    '-map', '0:v', '-c:v', 'libx264', '-g', '12', '-profile:v', 'baseline', '-muxdelay', '0', '-f', 'mpegts', 'pipe:1']);
  const packets = [];
  let counter = 0, frame = 0;
  for (let at = 0; at < video.length; at += 188) {
    const packet = video.subarray(at, at + 188);
    assert.equal(packet[0], 0x47);
    const pid = packet.readUInt16BE(1) & 8191;
    if (pid === 0x1000) insertStream(packet, descriptors);
    packets.push(packet);
    if (pid !== 0x100 || !(packet[1] & 0x40)) continue;
    for (const [milliseconds, data] of events) {
      if (Math.floor(milliseconds * 12 / 1000) !== frame) continue;
      const pts = milliseconds * 90;
      const length = data[0] === 0x10 ? 36 : 5;
      const pes = Buffer.from([0, 0, 1, 0xbd, ...u16(3 + length + data.length), 0x84, 0x80, length,
        0x21 | (pts >>> 29 & 14), pts >>> 22, 1 | (pts >>> 14 & 254), pts >>> 7, 1 | (pts << 1 & 254),
        ...Array(length - 5).fill(0xff), ...data]);
      for (let offset = 0; offset < pes.length; offset += 184) {
        const payload = pes.subarray(offset, offset + 184);
        const unit = Buffer.alloc(188, 0xff);
        const padding = 184 - payload.length;
        unit.set([0x47, offset ? 1 : 0x41, 0x20, (padding ? 0x30 : 0x10) | (counter++ & 15)]);
        if (padding) unit[4] = padding - 1;
        if (padding > 1) unit[5] = 0;
        payload.copy(unit, 4 + padding);
        packets.push(unit);
      }
    }
    frame++;
  }
  assert.equal(frame, 144);
  return Buffer.concat(packets);
}

export function aribProgram() {
  const events = [];
  for (const start of [0, 6000]) {
    const add = (ms, group) => events.push([start + ms, [0x80, 0xff, 0xf0, ...group]]);
    add(0, management);
    add(100, japanese);
    add(200, portuguese);
    add(1000, management);
    add(4100, clear);
  }
  return transportStream([0xfd, 2, 0, 8, 0x52, 1, 0x30], events);
}

// ETS 300 706 packets transmitted least significant bit first in DVB.
const hamming = [0x15, 2, 0x49, 0x5e, 0x64, 0x73, 0x38, 0x2f, 0xd0, 0xc7, 0x8c, 0x9b, 0xa1, 0xb6, 0xfd, 0xea];
const reverse = n => Number.parseInt(n.toString(2).padStart(8, '0').split('').reverse().join(''), 2);
const ham = byte => [hamming[byte & 15], hamming[byte >>> 4]];
const odd = n => n | (n.toString(2).split('1').length % 2 << 7);
export const teletextLine = (page, row, bytes = [], national = 0, erase = true) => {
  const payload = row === 0
    ? [...ham(page & 255), ...ham(erase ? 128 : 0), ...ham(128), ...ham(1 | reverse(national)), ...Array(32).fill(32)]
    : [...bytes, ...Array(40 - bytes.length).fill(32)].map(odd);
  return [3, 44, 0xe7, 0xe4, ...[...ham(row << 3 | (page >> 8 & 7)), ...payload].map(reverse)];
};
export const teletextText = (page, row, color, text, controls = []) => teletextLine(page, row,
  [32, 32, color, 11, 11, ...controls, ...Buffer.from(text, 'ascii'), 10, 10]);
export const teletextPacket = (...lines) => Uint8Array.from([0x10, ...lines.flat()]);

export function teletextProgram() {
  const events = [];
  const page = 0x888, other = 0x234, guide = 0x100;
  const header = number => teletextLine(number, 0);
  const stuffing = [255, 44, ...Array(44).fill(255)];
  for (const start of [0, 6000]) {
    const add = (ms, ...lines) => events.push([start + ms, teletextPacket(...lines)]);
    add(100, header(page), teletextText(page, 21, 1, 'RED', [13]), stuffing);
    add(200, header(other), teletextText(other, 22, 6, 'CIEL'), stuffing);
    add(600, header(guide), teletextText(guide, 6, 2, 'GUIDE'), stuffing);
    add(3400, header(other), stuffing, stuffing);
    add(4200, header(page), stuffing, stuffing);
  }
  return transportStream([0x56, 10, ...Buffer.from('eng'), 9, 0, ...Buffer.from('eng'), 16, 0x88,
    0x46, 5, ...Buffer.from('fra'), 42, 0x34], events);
}

// Line-21 pairs and DTVCC service blocks are carried inside H.264. The
// resulting TS contains one video PID and no elementary subtitle stream.
export function closedCaptionProgram(lateOnly = false, advertise = false) {
  const events = new Map();
  const parity = value => value | ((value.toString(2).split('1').length & 1) << 7);
  const analog = bytes => {
    const result = [];
    for (let at = 0; at < bytes.length; at += 2) result.push(252, parity(bytes[at]), parity(bytes[at + 1]));
    return result;
  };
  let sequence = 0;
  const digital = (channel, commands) => {
    assert.ok(commands.length <= 31 && channel >= 7);
    const block = [0xe0 | commands.length, 0xc0 | channel, ...commands];
    if (!(block.length & 1)) block.push(0);
    const packet = [255, sequence++ % 4 * 64 + (block.length + 1) / 2, block[0]];
    for (let i = 1; i < block.length; i += 2) packet.push(254, block[i], block[i + 1]);
    return packet;
  };
  const page = [0x98, 56, 0x80 | 99, 50, 0x70, 11, 22, 0x91, 15, 192, 0];
  const north = analog([20, 32, 20, 104, 78, 79, 82, 84, 72, 32, 20, 47]);
  if (!lateOnly) {
    for (const frame of [1, 73]) {
      // DefineWindow updates a hidden window in place. Explicitly delete
      // the old one before sending a fresh independent display set.
      const cc = digital(9, [0x8c, 1, ...page, ...Buffer.from('South'), 0x8d, 25, 0x8a, 1]);
      events.set(frame, [...north, ...cc.slice(0, 9)]);
      events.set(frame + 1, cc.slice(9));
      events.set(frame + 48, analog([20, 44]));
    }
  }
  events.set(111, digital(21, [0x98, 24, 0x80 | 99, 50, 0x70, 9, 22,
    0x97, 48, 0, 12, 0x22, 0x91, 63, 192, 0, ...Buffer.from('West'), 0x89, 1]));
  const source = execFileSync('ffmpeg', ['-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i',
    'color=black:s=320x180:r=12:d=12', '-an', '-c:v', 'libx264', '-x264-params', 'aud=1',
    '-profile:v', 'baseline', '-g', '12', '-bf', '0', '-f', 'h264', 'pipe:1']);
  const chunks = [], delimiter = Buffer.from([0, 0, 1, 9]);
  let start = 0, frame = 0;
  for (let offset = source.indexOf(delimiter); offset >= 0; offset = source.indexOf(delimiter, offset + delimiter.length)) {
    const triples = events.get(frame++);
    if (!triples) continue;
    const t35 = [181, 0, 49, ...Buffer.from('GA94'), 3, 64 + triples.length / 3, 255, ...triples, 255];
    const sei = [0, 0, 0, 1, 6, 4, t35.length];
    for (const byte of t35) {
      if (byte <= 3 && !sei.at(-2) && !sei.at(-1)) sei.push(3);
      sei.push(byte);
    }
    chunks.push(source.subarray(start, offset + 5));
    start = offset + 5;
    chunks.push(Buffer.from([...sei, 128]));
  }
  assert.equal(frame, 144);
  const program = execFileSync('ffmpeg', ['-loglevel', 'error', '-r', '12', '-f', 'h264', '-i', 'pipe:0', '-c:v', 'copy',
    '-muxdelay', '0', '-f', 'mpegts', 'pipe:1'], { input: Buffer.concat([...chunks, source.subarray(start)]) });
  if (advertise) {
    for (let at = 0; at < program.length; at += 188) {
      const packet = program.subarray(at, at + 188);
      if ((packet.readUInt16BE(1) & 8191) === 0x1000)
        insertStream(packet, [0x86, 7, 0xe1, ...Buffer.from('spa'), 0xc9, 0x7f, 0xff], true);
    }
  }
  return program;
}
