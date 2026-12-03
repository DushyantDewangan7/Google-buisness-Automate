const test = require('node:test');
const assert = require('node:assert/strict');
const { fromNominatim, merge } = require('../../app/public/js/address-fill.js');

test('the map address becomes the street line, town and PIN code', () => {
  const a = { house_number: '5-2-1', road: 'Eluru Road', suburb: 'Governorpet', city: 'Vijayawada', postcode: '520 002', state: 'Andhra Pradesh' };
  assert.deepEqual(fromNominatim(a), { address_line: '5-2-1, Eluru Road, Governorpet', city: 'Vijayawada', pincode: '520002' });
});

test('a village stands in for the town, and a postcode that is not an Indian PIN is left out', () => {
  assert.deepEqual(fromNominatim({ road: 'Main Road', village: 'Gannavaram', postcode: '52101' }),
    { address_line: 'Main Road', city: 'Gannavaram', pincode: '' });
  assert.deepEqual(fromNominatim({ town: 'Nuzvid', postcode: '021101' }), { address_line: '', city: 'Nuzvid', pincode: '' });
});

test('no address from the map gives empty fields instead of an error', () => {
  assert.deepEqual(fromNominatim(undefined), { address_line: '', city: '', pincode: '' });
});

test('the map address is cut to what the form accepts', () => {
  const got = fromNominatim({ road: 'R'.repeat(250), city: 'C'.repeat(90) });
  assert.equal(got.address_line.length, 200);
  assert.equal(got.city.length, 60);
});

test('fields the person did not type follow the pin, fields they typed keep their text', () => {
  const current = { address_line: '12, Old Road', city: 'Vijayawada', pincode: '520001' };
  const fromMap = { address_line: 'Eluru Road, Governorpet', city: 'Vijayawada', pincode: '520002' };
  const got = merge(current, fromMap, { address_line: true });
  assert.deepEqual(got.values, { address_line: '12, Old Road', city: 'Vijayawada', pincode: '520002' });
  assert.equal(got.filled, 2);
  assert.equal(got.kept, 1);
});

test('moving the pin to a spot without a PIN code clears the PIN the map filled before, not one the person typed', () => {
  const current = { address_line: 'Eluru Road', city: 'Vijayawada', pincode: '520002' };
  const fromMap = { address_line: 'Bandar Road', city: 'Vijayawada', pincode: '' };
  assert.equal(merge(current, fromMap, {}).values.pincode, '');
  assert.equal(merge(current, fromMap, { pincode: true }).values.pincode, '520002');
});
