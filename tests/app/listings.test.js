const test = require('node:test');
const assert = require('node:assert/strict');
const { validateListing, TYPES } = require('../../app/listings.js');

const shop = (over = {}) => ({
  type: 'shop', title: 'Sri Sai Hardware', lat: '16.5062', lng: '80.648', address_line: '12-3-45, Test Road',
  landmark: 'Opp. SBI ATM', city: 'Vijayawada', pincode: '520001', description: 'Paints and pipes since 2009.',
  phone: '98765 43210', category: 'Hardware store', hours: '9:30 am – 9:30 pm', ...over,
});

test('the three kinds of listing', () => {
  assert.deepEqual(Object.keys(TYPES), ['shop', 'home', 'other']);
});

test('a complete shop listing is accepted and tidied', () => {
  const { value, errors } = validateListing(shop({ title: '  Sri   Sai Hardware ', phone: '+91 98765-43210' }));
  assert.deepEqual(errors, {});
  assert.equal(value.title, 'Sri Sai Hardware');
  assert.equal(value.phone, '9876543210');
  assert.equal(value.lat, 16.5062);
  assert.equal(value.lng, 80.648);
  assert.equal(value.rent, null);
  assert.equal(value.category, 'Hardware store');
});

test('every missing required field gets its own plain message', () => {
  const { errors } = validateListing({});
  assert.deepEqual(Object.keys(errors).sort(), ['address_line', 'city', 'location', 'title', 'type']);
  assert.match(errors.type, /what you're posting/);
  assert.match(errors.location, /pin on the map/);
});

test('a home for rent needs the monthly rent; commas are fine; shop-only fields are dropped', () => {
  assert.match(validateListing(shop({ type: 'home' })).errors.rent, /monthly rent/);
  const { value, errors } = validateListing(shop({ type: 'home', rent: '12,000', bedrooms: '2' }));
  assert.deepEqual(errors, {});
  assert.equal(value.rent, 12000);
  assert.equal(value.bedrooms, 2);
  assert.equal(value.category, null);
  assert.equal(value.hours, null);
  assert.match(validateListing(shop({ type: 'home', rent: '0' })).errors.rent, /monthly rent/);
  assert.match(validateListing(shop({ type: 'home', rent: '12k' })).errors.rent, /monthly rent/);
  assert.match(validateListing(shop({ type: 'home', rent: '9000', bedrooms: '25' })).errors.bedrooms, /0 to 20/);
});

test('phone: Indian mobile in any common form, or blank', () => {
  for (const p of ['9876543210', '098765 43210', '+91 98765 43210', '91-98765-43210']) {
    assert.equal(validateListing(shop({ phone: p })).value.phone, '9876543210', p);
  }
  assert.equal(validateListing(shop({ phone: '' })).value.phone, null);
  for (const p of ['12345', '5876543210', '98765432101', 'call me']) {
    assert.match(validateListing(shop({ phone: p })).errors.phone, /10-digit mobile/, p);
  }
});

test('location must be a real point', () => {
  for (const [lat, lng] of [['91', '80'], ['16', '181'], ['abc', '80'], ['', ''], ['16', '']]) {
    assert.match(validateListing(shop({ lat, lng })).errors.location, /pin on the map/, `${lat},${lng}`);
  }
});

test('lengths, PIN code and unknown type', () => {
  assert.match(validateListing(shop({ title: 'AB' })).errors.title, /3 to 80/);
  assert.match(validateListing(shop({ title: 'x'.repeat(81) })).errors.title, /3 to 80/);
  assert.match(validateListing(shop({ description: 'x'.repeat(1001) })).errors.description, /1000/);
  assert.match(validateListing(shop({ pincode: '52001' })).errors.pincode, /6 digits/);
  assert.equal(validateListing(shop({ pincode: '' })).value.pincode, null);
  assert.match(validateListing(shop({ type: 'car' })).errors.type, /what you're posting/);
});

test('control characters are removed; line breaks survive only in the description', () => {
  const { value } = validateListing(shop({ title: 'Sri\u0000 Sai\nHardware', description: 'Line one\r\nLine two\u0007' }));
  assert.equal(value.title, 'Sri Sai Hardware');
  assert.equal(value.description, 'Line one\nLine two');
});

test('Telugu names are kept as typed', () => {
  const { value, errors } = validateListing(shop({ title: 'శ్రీ సాయి హార్డ్‌వేర్' }));
  assert.deepEqual(errors, {});
  assert.equal(value.title, 'శ్రీ సాయి హార్డ్‌వేర్');
});
