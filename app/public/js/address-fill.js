/*
 * Address fields filled from the map pin (OpenStreetMap's reverse lookup).
 * Works in the browser (window.AddressFill) and in Node (require).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AddressFill = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FIELDS = ['address_line', 'city', 'pincode'];

  /** Nominatim's `address` object → the form's street line, town and PIN code, cut to what the form accepts. */
  function fromNominatim(a) {
    a = a || {};
    var pin = String(a.postcode || '').replace(/\s+/g, '');
    return {
      address_line: [a.house_number, a.road, a.neighbourhood || a.suburb].filter(Boolean).join(', ').slice(0, 200),
      city: String(a.city || a.town || a.village || a.county || '').slice(0, 60),
      pincode: /^[1-9]\d{5}$/.test(pin) ? pin : '',
    };
  }

  /**
   * What the address fields should hold after the pin moves: a field the person typed in keeps their text,
   * every other field takes the map's value for the new spot (or goes empty, so an old spot's value never lingers).
   */
  function merge(current, fromMap, typed) {
    var values = {};
    var filled = 0;
    var kept = 0;
    FIELDS.forEach(function (f) {
      if (typed && typed[f]) { values[f] = current[f]; kept++; return; }
      values[f] = fromMap[f] || '';
      if (values[f]) filled++;
    });
    return { values: values, filled: filled, kept: kept };
  }

  return { FIELDS: FIELDS, fromNominatim: fromNominatim, merge: merge };
});
