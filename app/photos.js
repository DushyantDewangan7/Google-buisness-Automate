'use strict';
/*
 * Uploaded photos: accept JPEG and PNG only (checked by their bytes), strip camera metadata
 * (EXIF with GPS, XMP, comments, PNG text chunks), and save under a random name.
 * The browser already re-encodes photos, which drops metadata; this is the server's own guarantee.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

class PhotoError extends Error {}

const NOT_AN_IMAGE = 'Photos must be JPG or PNG images.';
const DAMAGED = 'This photo looks damaged. Take it again or choose another one.';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

function detectType(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  return null;
}

/** APP1 (EXIF/XMP), APP3–APP13, APP15 and COM go; APP0 (JFIF), APP2 (colour profile), APP14 (Adobe) stay. */
function dropJpegSegment(marker) {
  return marker === 0xe1 || (marker >= 0xe3 && marker <= 0xed) || marker === 0xef || marker === 0xfe;
}

function stripJpeg(buf) {
  const out = [buf.subarray(0, 2)];
  let off = 2;
  for (;;) {
    if (off + 4 > buf.length || buf[off] !== 0xff) throw new PhotoError(DAMAGED);
    const marker = buf[off + 1];
    if (marker === 0xff) { off += 1; continue; }
    const len = buf.readUInt16BE(off + 2);
    if (len < 2 || off + 2 + len > buf.length) throw new PhotoError(DAMAGED);
    if (marker === 0xda) {
      // Image data. Keep it up to the end-of-image marker; anything appended after it
      // (motion-photo video, extra pictures with their own EXIF) is dropped.
      const eoi = buf.indexOf(Buffer.from([0xff, 0xd9]), off + 2 + len);
      if (eoi < 0) throw new PhotoError(DAMAGED);
      out.push(buf.subarray(off, eoi + 2));
      return Buffer.concat(out);
    }
    if (!dropJpegSegment(marker)) out.push(buf.subarray(off, off + 2 + len));
    off += 2 + len;
  }
}

function stripPng(buf) {
  const out = [PNG_SIGNATURE];
  let off = 8;
  for (;;) {
    if (off + 12 > buf.length) throw new PhotoError(DAMAGED);
    const len = buf.readUInt32BE(off);
    const end = off + 12 + len;
    if (end > buf.length) throw new PhotoError(DAMAGED);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (!PNG_DROP.has(type)) out.push(buf.subarray(off, end));
    off = end;
    if (type === 'IEND') return Buffer.concat(out);
  }
}

/** Returns { type, ext, data } with metadata removed, or throws PhotoError with a plain message. */
function cleanPhoto(buf) {
  const type = detectType(buf);
  if (type === 'jpeg') return { type, ext: 'jpg', data: stripJpeg(buf) };
  if (type === 'png') return { type, ext: 'png', data: stripPng(buf) };
  throw new PhotoError(NOT_AN_IMAGE);
}

/** Write a cleaned photo under an unguessable name; returns the file name. */
function savePhoto(dir, cleaned) {
  fs.mkdirSync(dir, { recursive: true });
  const file = `${crypto.randomBytes(16).toString('hex')}.${cleaned.ext}`;
  fs.writeFileSync(path.join(dir, file), cleaned.data, { flag: 'wx' });
  return file;
}

module.exports = { PhotoError, detectType, cleanPhoto, savePhoto };
