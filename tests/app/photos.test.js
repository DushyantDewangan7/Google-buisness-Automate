const test = require('node:test');
const assert = require('node:assert/strict');
const { readGps } = require('../../app/public/js/exif-gps.js');
const photos = require('../../app/photos.js');
const { makeJpeg, makePng, SCAN } = require('../helpers/images.js');

const close = (a, b) => Math.abs(a - b) < 1e-4;

test('reads the GPS position a phone camera writes (little-endian EXIF)', () => {
  const gps = readGps(makeJpeg({ gps: { lat: 16.5062, lng: 80.648 } }));
  assert.ok(close(gps.lat, 16.5062) && close(gps.lng, 80.648), JSON.stringify(gps));
});

test('reads big-endian EXIF and south/west positions', () => {
  const gps = readGps(makeJpeg({ gps: { lat: -33.8568, lng: -70.6483 }, bigEndian: true }));
  assert.ok(close(gps.lat, -33.8568) && close(gps.lng, -70.6483), JSON.stringify(gps));
});

test('works on an ArrayBuffer as the browser gives it', () => {
  const b = makeJpeg({ gps: { lat: 17.385, lng: 78.4867 } });
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
  assert.ok(close(readGps(ab).lat, 17.385));
});

test('no GPS, not a JPEG, truncated or 0,0 → null, never a throw', () => {
  assert.equal(readGps(makeJpeg()), null);
  assert.equal(readGps(makePng()), null);
  assert.equal(readGps(Buffer.from('hello')), null);
  assert.equal(readGps(new Uint8Array(0)), null);
  const full = makeJpeg({ gps: { lat: 16.5, lng: 80.6 } });
  for (const cut of [4, 20, 40, 90, 140]) assert.equal(readGps(full.subarray(0, cut)), null, `cut ${cut}`);
  assert.equal(readGps(makeJpeg({ gps: { lat: 0, lng: 0 } })), null);
});

test('detects JPEG and PNG by their bytes, not their names', () => {
  assert.equal(photos.detectType(makeJpeg()), 'jpeg');
  assert.equal(photos.detectType(makePng()), 'png');
  assert.equal(photos.detectType(Buffer.from('GIF89a......')), null);
  assert.equal(photos.detectType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(photos.detectType(Buffer.alloc(0)), null);
});

test('cleanPhoto strips EXIF (GPS), XMP and comments from a JPEG and keeps the image data', () => {
  const dirty = makeJpeg({ gps: { lat: 16.5062, lng: 80.648 }, xmp: true, comment: true });
  const { type, ext, data } = photos.cleanPhoto(dirty);
  assert.equal(type, 'jpeg');
  assert.equal(ext, 'jpg');
  assert.equal(readGps(data), null);
  for (const s of ['Exif', 'xmpmeta', 'Test Road']) assert.ok(!data.includes(s), s);
  assert.ok(data.includes(Buffer.from('JFIF', 'latin1')));
  assert.ok(data.subarray(-SCAN.length - 2).equals(Buffer.concat([SCAN, Buffer.from([0xff, 0xd9])])));
  assert.ok(data.length < dirty.length);
});

test('cleanPhoto strips eXIf and text chunks from a PNG', () => {
  const { type, ext, data } = photos.cleanPhoto(makePng({ exif: true, text: true }));
  assert.equal(type, 'png');
  assert.equal(ext, 'png');
  for (const s of ['eXIf', 'tEXt', 'secret']) assert.ok(!data.includes(s), s);
  for (const s of ['IHDR', 'IDAT', 'IEND']) assert.ok(data.includes(s), s);
});

test('cleanPhoto refuses other files and broken images in plain words', () => {
  assert.throws(() => photos.cleanPhoto(Buffer.from('GIF89a')), (e) => e instanceof photos.PhotoError && /JPG or PNG/.test(e.message));
  const truncated = makeJpeg({ gps: { lat: 1, lng: 1 } }).subarray(0, 30);
  assert.throws(() => photos.cleanPhoto(truncated), (e) => e instanceof photos.PhotoError && /damaged/.test(e.message));
  assert.throws(() => photos.cleanPhoto(makePng().subarray(0, 20)), (e) => e instanceof photos.PhotoError && /damaged/.test(e.message));
});
