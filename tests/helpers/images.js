// Test utility: byte-level JPEG/PNG builders (no image library). The JPEG carries a real EXIF/TIFF GPS block.
const zlib = require('node:zlib');

function segment(marker, payload) {
  const len = Buffer.alloc(2);
  len.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), len, payload]);
}

function dms(deg) {
  const d = Math.floor(deg);
  const mFloat = (deg - d) * 60;
  const m = Math.floor(mFloat);
  const s = Math.round((mFloat - m) * 60 * 100);
  return [[d, 1], [m, 1], [s, 100]];
}

/** "Exif\0\0" + TIFF with IFD0 → GPS IFD (lat/lng as degrees, minutes, seconds rationals). */
function exifGps({ lat, lng, bigEndian = false }) {
  const tiff = Buffer.alloc(128);
  const u16 = (v, o) => (bigEndian ? tiff.writeUInt16BE(v, o) : tiff.writeUInt16LE(v, o));
  const u32 = (v, o) => (bigEndian ? tiff.writeUInt32BE(v, o) : tiff.writeUInt32LE(v, o));
  tiff.write(bigEndian ? 'MM' : 'II', 0, 'latin1');
  u16(42, 2);
  u32(8, 4);
  // IFD0: one entry, GPSInfo pointer
  u16(1, 8);
  u16(0x8825, 10); u16(4, 12); u32(1, 14); u32(26, 18);
  u32(0, 22);
  // GPS IFD at 26: four entries
  u16(4, 26);
  const entry = (i, tag, type, count, value) => { const o = 28 + i * 12; u16(tag, o); u16(type, o + 2); u32(count, o + 4); value(o + 8); };
  entry(0, 1, 2, 2, (o) => tiff.write(lat < 0 ? 'S' : 'N', o, 'latin1'));
  entry(1, 2, 5, 3, (o) => u32(80, o));
  entry(2, 3, 2, 2, (o) => tiff.write(lng < 0 ? 'W' : 'E', o, 'latin1'));
  entry(3, 4, 5, 3, (o) => u32(104, o));
  u32(0, 76);
  const rationals = (vals, at) => vals.forEach(([n, d], i) => { u32(n, at + i * 8); u32(d, at + i * 8 + 4); });
  rationals(dms(Math.abs(lat)), 80);
  rationals(dms(Math.abs(lng)), 104);
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
}

const SCAN = Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78]); // entropy-coded bytes incl. stuffing + RST

/** A structurally valid JPEG: SOI, APP0, [APP1 EXIF], [APP1 XMP], [COM], DQT, SOS, scan data, EOI. */
function makeJpeg({ gps, bigEndian = false, xmp = false, comment = false } = {}) {
  const parts = [Buffer.from([0xff, 0xd8])];
  parts.push(segment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')));
  if (gps) parts.push(segment(0xe1, exifGps({ ...gps, bigEndian })));
  if (xmp) parts.push(segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>secret</x:xmpmeta>', 'latin1')));
  if (comment) parts.push(segment(0xfe, Buffer.from('taken at 12-3-45 Test Road', 'latin1')));
  parts.push(segment(0xdb, Buffer.alloc(65, 1)));
  parts.push(segment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])));
  parts.push(SCAN, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

function crc32(buf) {
  return zlib.crc32(buf) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A 1×1 PNG, optionally with eXIf and tEXt chunks. */
function makePng({ exif = false, text = false } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (exif) parts.push(chunk('eXIf', exifGps({ lat: 16.5, lng: 80.6 }).subarray(6)));
  if (text) parts.push(chunk('tEXt', Buffer.from('Comment\0secret', 'latin1')));
  parts.push(chunk('IDAT', zlib.deflateSync(Buffer.from([0, 200, 30, 40]))), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

module.exports = { makeJpeg, makePng, SCAN };
