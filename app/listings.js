'use strict';
/*
 * What a listing may contain, and the plain-language message for each field that is wrong.
 * validateListing(fields) → { value, errors }; errors is {} when the listing can be saved.
 */

const TYPES = {
  shop: { label: 'Shop' },
  home: { label: 'Home for rent' },
  other: { label: 'Other place' },
};

const MESSAGES = {
  type: "Choose what you're posting: a shop, a home for rent, or something else.",
  title: 'Add a name (3 to 80 characters).',
  location: 'Put a pin on the map where the place is.',
  address_line: 'Add the address (door number and street), up to 200 characters.',
  landmark: 'Keep the landmark under 120 characters.',
  city: 'Add the town or city.',
  pincode: 'A PIN code is 6 digits, like 520001.',
  description: 'Keep the description under 1000 characters.',
  phone: 'Enter a 10-digit mobile number, like 98765 43210, or leave it blank.',
  rent: 'Add the monthly rent in rupees, like 12000.',
  bedrooms: 'Bedrooms must be a number from 0 to 20.',
  category: 'Keep this under 60 characters.',
  hours: 'Keep the opening hours under 60 characters.',
};

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g; // Cc only: Telugu joiners (U+200C/U+200D) are kept

/** One line of text: control characters removed, runs of whitespace collapsed. Blank → null. */
function line(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/[\r\n\t]+/g, ' ').replace(CONTROL, '').replace(/\s+/g, ' ').trim();
  return s === '' ? null : s;
}

function paragraph(v) {
  if (v === undefined || v === null) return null;
  const s = String(v)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s === '' ? null : s;
}

function number(v) {
  const s = line(v);
  if (s === null || !/^-?\d+(\.\d+)?$/.test(s)) return NaN;
  return Number(s);
}

function wholeNumber(v) {
  const s = line(v);
  if (s === null) return null;
  const digits = s.replace(/,/g, '');
  return /^\d+$/.test(digits) ? Number(digits) : NaN;
}

/** Indian mobile: +91 / 91 / 0 prefix and spaces or dashes allowed; stored as 10 digits. */
function mobile(v) {
  const s = line(v);
  if (s === null) return null;
  if (!/^[+\d\s-]+$/.test(s)) return NaN;
  let d = s.replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : NaN;
}

function validateListing(input = {}) {
  const errors = {};
  const fail = (field) => { errors[field] = MESSAGES[field]; };
  const tooLong = (field, s, max) => { if (s !== null && [...s].length > max) fail(field); };

  const type = line(input.type);
  if (!Object.hasOwn(TYPES, type || '')) fail('type');

  const title = line(input.title);
  if (title === null || [...title].length < 3 || [...title].length > 80) fail('title');

  const lat = number(input.lat);
  const lng = number(input.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) fail('location');

  const address_line = line(input.address_line);
  if (address_line === null) fail('address_line');
  tooLong('address_line', address_line, 200);

  const landmark = line(input.landmark);
  tooLong('landmark', landmark, 120);

  const city = line(input.city);
  if (city === null) fail('city');
  tooLong('city', city, 60);

  const pincode = line(input.pincode);
  if (pincode !== null && !/^[1-9]\d{5}$/.test(pincode)) fail('pincode');

  const description = paragraph(input.description);
  tooLong('description', description, 1000);

  const phone = mobile(input.phone);
  if (Number.isNaN(phone)) fail('phone');

  let rent = null;
  let bedrooms = null;
  let category = null;
  let hours = null;
  if (type === 'home') {
    rent = wholeNumber(input.rent);
    if (rent === null || Number.isNaN(rent) || rent < 1 || rent > 10_000_000) fail('rent');
    bedrooms = wholeNumber(input.bedrooms);
    if (bedrooms !== null && (Number.isNaN(bedrooms) || bedrooms > 20)) fail('bedrooms');
  } else if (type === 'shop' || type === 'other') {
    category = line(input.category);
    tooLong('category', category, 60);
    if (type === 'shop') {
      hours = line(input.hours);
      tooLong('hours', hours, 60);
    }
  }

  return {
    value: {
      type, title, lat, lng, address_line, landmark, city, pincode, description,
      phone: Number.isNaN(phone) ? null : phone, rent, bedrooms, category, hours,
    },
    errors,
  };
}

module.exports = { TYPES, MESSAGES, validateListing };
