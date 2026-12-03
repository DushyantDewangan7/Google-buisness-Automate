/*
 * Read the GPS position a phone camera stores in a JPEG's EXIF block.
 * Works in the browser (window.ExifGps.readGps(arrayBuffer)) and in Node (require).
 * Returns { lat, lng } or null; never throws on broken or unusual files.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExifGps = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"

  function toView(input) {
    if (input instanceof ArrayBuffer) return new DataView(input);
    if (input && ArrayBuffer.isView(input)) return new DataView(input.buffer, input.byteOffset, input.byteLength);
    return null;
  }

  function isExif(v, at) {
    for (var i = 0; i < EXIF_HEADER.length; i++) if (v.getUint8(at + i) !== EXIF_HEADER[i]) return false;
    return true;
  }

  function findExif(v) {
    if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return null;
    var off = 2;
    while (off + 4 <= v.byteLength) {
      if (v.getUint8(off) !== 0xff) return null;
      var marker = v.getUint8(off + 1);
      if (marker === 0xff) { off += 1; continue; }
      if (marker === 0xda || marker === 0xd9) return null; // image data starts: no EXIF before it
      var len = v.getUint16(off + 2);
      if (len < 2 || off + 2 + len > v.byteLength) return null;
      if (marker === 0xe1 && len >= 8 && isExif(v, off + 4)) {
        return new DataView(v.buffer, v.byteOffset + off + 10, len - 8);
      }
      off += 2 + len;
    }
    return null;
  }

  function gpsFromTiff(t) {
    var order = t.getUint16(0);
    var le = order === 0x4949;
    if (!le && order !== 0x4d4d) return null;
    var u16 = function (o) { return t.getUint16(o, le); };
    var u32 = function (o) { return t.getUint32(o, le); };
    if (u16(2) !== 42) return null;

    var ifd0 = u32(4);
    var gpsIfd = null;
    for (var i = 0, n = u16(ifd0); i < n; i++) {
      var e = ifd0 + 2 + i * 12;
      if (u16(e) === 0x8825) gpsIfd = u32(e + 8);
    }
    if (gpsIfd === null) return null;

    var tags = {};
    for (var j = 0, m = u16(gpsIfd); j < m; j++) {
      var g = gpsIfd + 2 + j * 12;
      var tag = u16(g);
      var type = u16(g + 2);
      var count = u32(g + 4);
      if ((tag === 1 || tag === 3) && type === 2) tags[tag] = String.fromCharCode(t.getUint8(g + 8));
      if ((tag === 2 || tag === 4) && type === 5 && count === 3) {
        var at = u32(g + 8);
        var parts = [];
        for (var k = 0; k < 3; k++) {
          var den = u32(at + k * 8 + 4);
          if (den === 0) return null;
          parts.push(u32(at + k * 8) / den);
        }
        tags[tag] = parts[0] + parts[1] / 60 + parts[2] / 3600;
      }
    }
    if (tags[2] === undefined || tags[4] === undefined) return null;
    var lat = tags[1] === 'S' ? -tags[2] : tags[2];
    var lng = tags[3] === 'W' ? -tags[4] : tags[4];
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    if (lat === 0 && lng === 0) return null; // cameras write 0,0 when they had no fix
    return { lat: lat, lng: lng };
  }

  function readGps(input) {
    try {
      var v = toView(input);
      if (!v) return null;
      var tiff = findExif(v);
      return tiff ? gpsFromTiff(tiff) : null;
    } catch (e) {
      return null; // truncated or malformed: no position, not an error for the person posting
    }
  }

  return { readGps: readGps };
});
