/* Post (or edit) a place: kind + name, photos, pin + address, details. */
(async function () {
  'use strict';
  var el = App.el;
  var me = await App.loadMe();
  App.header('post');
  App.showFlash();

  var main = document.getElementById('main');
  var form = document.getElementById('form');
  if (!me.user) {
    App.signInPanel(main.appendChild(el('div')), 'post a place');
    return;
  }

  var MAX = me.app.maxPhotos || 5;
  var editId = Number(new URLSearchParams(location.search).get('id')) || null;
  var state = { type: null, photos: [], pin: null };
  var $ = function (id) { return document.getElementById(id); };

  // Load the place being edited before showing the form, so the pin map is built at its real size.
  var editing = null;
  if (editId) {
    var got = await App.api('GET', '/api/listings/' + editId);
    if (!got.ok || !got.data.listing.mine) {
      main.replaceChildren(el('div', { class: 'panel' }, el('h2', { text: 'You can only edit your own places' }), el('a', { class: 'button', href: '/mine', text: 'Go to My places' })));
      return;
    }
    editing = got.data.listing;
  }
  form.hidden = false;

  // ---------- kind of place ----------
  var TEXT = {
    shop: { title: 'Shop name', hint: 'Exactly as it is on the board.', ph: 'Sri Sai Hardware', cat: 'What does it sell?', catPh: 'Hardware and paints' },
    home: { title: 'Title', hint: 'Like “2BHK near Benz Circle” or “Room for working men”.', ph: '2BHK near Benz Circle' },
    other: { title: 'Name of the place', hint: 'As people around know it.', ph: 'Sai Function Hall', cat: 'What is it?', catPh: 'Function hall' },
  };
  function applyType(type) {
    state.type = type;
    var t = TEXT[type];
    $('title-label').textContent = t.title;
    $('title-hint').textContent = t.hint;
    $('title').placeholder = t.ph;
    if (t.cat) { $('category-label').textContent = t.cat; $('category').placeholder = t.catPh; }
    form.querySelectorAll('[data-for]').forEach(function (node) {
      node.hidden = node.dataset.for.split(' ').indexOf(type) < 0;
    });
    updatePreview();
  }
  form.querySelectorAll('input[name=type]').forEach(function (r) {
    r.addEventListener('change', function () { applyType(r.value); });
  });

  // ---------- photos ----------
  var grid = $('photo-grid');
  function renderPhotos() {
    var tiles = state.photos.map(function (p, i) {
      return el('div', { class: 'photo-tile' },
        el('img', { src: p.url, alt: 'Photo ' + (i + 1) }),
        i === 0 ? el('span', { class: 'cover', text: 'Cover' }) : null,
        el('button', {
          class: 'remove', type: 'button', 'aria-label': 'Remove photo ' + (i + 1), text: '×',
          onclick: function () {
            if (p.blob) URL.revokeObjectURL(p.url);
            state.photos.splice(i, 1);
            renderPhotos();
          },
        }));
    });
    if (state.photos.length < MAX) {
      var input = el('input', { type: 'file', accept: 'image/*', multiple: true, 'aria-label': 'Add photos' });
      input.addEventListener('change', function () { addFiles(Array.from(input.files)); });
      var icon = el('span', { 'aria-hidden': 'true' });
      icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>';
      tiles.push(el('label', { class: 'add-photo' }, icon, state.photos.length ? 'Add more' : 'Add photos', input));
    }
    grid.replaceChildren.apply(grid, tiles);
  }

  async function prepare(file) {
    var buf = await file.arrayBuffer();
    var gps = window.ExifGps.readGps(buf);
    var bitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch (e) {
      throw new Error('Could not read “' + file.name + '”. Choose a JPG or PNG photo. (On iPhone: Settings › Camera › Formats › Most Compatible.)');
    }
    // 1280 px at quality 0.8 is about 150–400 KB a photo, so 5 photos stay well under Vercel's 4.5 MB request limit
    var scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    var canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    var blob = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/jpeg', 0.8); });
    if (!blob) throw new Error('Could not prepare “' + file.name + '”. Try another photo.');
    return { blob: blob, url: URL.createObjectURL(blob), gps: gps };
  }

  async function addFiles(files) {
    setError('photos', null);
    var room = MAX - state.photos.length;
    if (files.length > room) App.toast('Only ' + MAX + ' photos fit. The first ' + room + ' were added.');
    for (var i = 0; i < Math.min(files.length, room); i++) {
      try {
        var p = await prepare(files[i]);
        state.photos.push(p);
        if (p.gps && (!state.pin || state.pinSource === 'none')) setPin([p.gps.lat, p.gps.lng], 'photo', 18);
      } catch (e) {
        setError('photos', e.message);
      }
    }
    renderPhotos();
  }

  // ---------- pin ----------
  var pickMap = L.map('pick-map', { scrollWheelZoom: false }).setView(App.DEFAULT_CENTER, 12);
  App.tiles(pickMap);
  var marker = null;
  var STATUS = {
    photo: 'Pin placed from the photo’s location. Drag it if it is not on the door.',
    device: 'Pin placed at your current location. Drag it onto the door if needed.',
    search: 'Pin placed at the search result. Drag it onto the exact door.',
    manual: 'Pin set. You can still drag it.',
    saved: 'This is where the place is now. Drag the pin to move it.',
  };
  function previewListing() {
    return { type: state.type || 'shop', title: $('title').value.trim() || 'Your place', rent: Number(String($('rent').value).replace(/,/g, '')) || null };
  }
  function updatePreview() {
    if (marker) marker.setIcon(App.pinIcon(previewListing(), 'drag'));
  }
  function setPin(latlng, source, zoom) {
    state.pin = L.latLng(latlng);
    state.pinSource = source;
    if (!marker) {
      marker = L.marker(state.pin, { draggable: true, icon: App.pinIcon(previewListing(), 'drag'), title: 'Drag to the exact door', keyboard: true, autoPan: true }).addTo(pickMap);
      marker.on('dragend', function () { state.pin = marker.getLatLng(); state.pinSource = 'manual'; showPinStatus('manual'); addressFromMap(); });
    } else {
      marker.setLatLng(state.pin);
    }
    pickMap.setView(state.pin, zoom || Math.max(pickMap.getZoom(), 17));
    showPinStatus(source);
    setError('location', null);
    if (source !== 'saved') addressFromMap(); // a saved place keeps its saved address until the pin moves
  }
  function showPinStatus(source) {
    var s = $('pin-status');
    s.textContent = STATUS[source];
    s.className = 'pin-status ok';
  }
  pickMap.on('click', function (e) { setPin(e.latlng, 'manual', pickMap.getZoom() < 16 ? 17 : pickMap.getZoom()); });
  $('title').addEventListener('input', updatePreview);
  $('rent').addEventListener('input', updatePreview);

  $('use-location').addEventListener('click', function () {
    if (!navigator.geolocation) return App.toast('This browser cannot share your location.');
    var b = $('use-location');
    b.disabled = true;
    b.textContent = 'Finding you…';
    navigator.geolocation.getCurrentPosition(
      function (p) { b.disabled = false; b.textContent = 'Use my current location'; setPin([p.coords.latitude, p.coords.longitude], 'device', 18); },
      function () { b.disabled = false; b.textContent = 'Use my current location'; App.toast('Location is off. Allow location for this site, or tap the map.'); },
      { enableHighAccuracy: true, timeout: 15000 }
    );
  });

  // address search (OpenStreetMap Nominatim: one request per click)
  var results = $('results');
  async function search() {
    var q = $('search').value.trim();
    if (q.length < 3) return App.toast('Type at least 3 letters of the area or address.');
    var b = $('search-button');
    b.disabled = true;
    var bounds = pickMap.getBounds().pad(2);
    // India only: without it, "Benz Circle" lists streets in Alaska and Minnesota before Vijayawada's
    var url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=en&countrycodes=in&q=' + encodeURIComponent(q) +
      '&viewbox=' + [bounds.getWest(), bounds.getNorth(), bounds.getEast(), bounds.getSouth()].map(function (n) { return n.toFixed(4); }).join(',');
    try {
      var found = await (await fetch(url)).json();
      results.replaceChildren.apply(results, found.length
        ? found.map(function (r) {
          return el('li', null, el('button', {
            type: 'button', text: r.display_name,
            onclick: function () { results.hidden = true; setPin([Number(r.lat), Number(r.lon)], 'search', 17); },
          }));
        })
        : [el('li', null, el('p', { class: 'hint', text: 'Nothing found. Try a nearby area name, then tap the map.' }))]);
      results.hidden = false;
    } catch (e) {
      App.toast('Search is not working right now. Tap the map instead.');
    } finally {
      b.disabled = false;
    }
  }
  $('search-button').addEventListener('click', search);
  $('search').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); search(); } });

  // ---------- address from the pin (OpenStreetMap reverse lookup: one request per pin move) ----------
  var autoAddress = $('auto-address');
  var addressStatus = $('address-status');
  var ADDRESS = AddressFill.FIELDS;
  var typed = {}; // address fields the person typed in: the map never overwrites them; emptying one hands it back
  ADDRESS.forEach(function (f) {
    $(f).addEventListener('input', function () { typed[f] = $(f).value.trim() !== ''; });
  });
  function sayAddress(text) {
    addressStatus.textContent = text || '';
    addressStatus.hidden = !text;
  }
  var lookupTimer = null;
  var lookupSeq = 0; // an answer that arrives after the pin moved again is ignored
  function addressFromMap(now) {
    clearTimeout(lookupTimer);
    lookupSeq++;
    if (!autoAddress.checked || !state.pin) return;
    if (ADDRESS.every(function (f) { return typed[f]; })) return sayAddress('The address stays as you wrote it.');
    lookupTimer = setTimeout(lookUpAddress, now ? 0 : 700);
  }
  async function lookUpAddress() {
    var seq = ++lookupSeq;
    var pin = state.pin;
    sayAddress('Finding the address for this spot…');
    try {
      var r = await (await fetch('https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&accept-language=en&lat=' +
        pin.lat.toFixed(6) + '&lon=' + pin.lng.toFixed(6))).json();
      if (seq !== lookupSeq || !autoAddress.checked) return;
      var current = {};
      ADDRESS.forEach(function (f) { current[f] = $(f).value; });
      var m = AddressFill.merge(current, AddressFill.fromNominatim(r.address), typed);
      ADDRESS.forEach(function (f) {
        $(f).value = m.values[f];
        if (m.values[f]) setError(f, null);
      });
      sayAddress(m.filled
        ? 'Address filled from the map. Check it, and add the door number if it is missing.' + (m.kept ? ' What you typed is kept.' : '')
        : 'The map has no address for this spot. Type it yourself.');
    } catch (e) {
      if (seq === lookupSeq) sayAddress('Could not look up the address. Type it yourself.');
    }
  }
  autoAddress.addEventListener('change', function () {
    $('auto-address-hint').textContent = autoAddress.checked
      ? 'Moving the pin fills the address. Anything you type stays as you typed it.'
      : 'The address stays as you type it, wherever the pin is.';
    addressFromMap(true);
    if (!autoAddress.checked) sayAddress(null);
  });

  // ---------- details ----------
  $('description').addEventListener('input', function () {
    $('description-count').textContent = $('description').value.length + ' / 1000';
  });

  // ---------- errors ----------
  function setError(field, message) {
    var p = form.querySelector('[data-error="' + field + '"]');
    if (!p) return;
    p.textContent = message || '';
    p.hidden = !message;
    var box = form.querySelector('[data-field="' + field + '"]');
    if (box) box.classList.toggle('has-error', Boolean(message));
  }
  function showErrors(errors) {
    form.querySelectorAll('[data-error]').forEach(function (p) { setError(p.dataset.error, null); });
    var first = null;
    Object.keys(errors).forEach(function (f) {
      setError(f, errors[f]);
      var target = form.querySelector('[data-error="' + f + '"]');
      if (target && (!first || (target.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING))) first = target;
    });
    if (first) {
      first.scrollIntoView({ behavior: 'smooth', block: 'center' });
      var input = first.closest('.field') && first.closest('.field').querySelector('input, select, textarea');
      if (input) input.focus({ preventScroll: true });
    }
  }

  // ---------- submit ----------
  var FIELDS = ['title', 'address_line', 'landmark', 'city', 'pincode', 'description', 'phone', 'rent', 'bedrooms', 'category', 'hours'];
  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    $('form-alert').hidden = true;
    var errors = {};
    if (!state.type) errors.type = "Choose what you're posting: a shop, a home for rent, or something else.";
    if (!state.photos.length) errors.photos = 'Add at least one photo of the place.';
    if (!state.pin) errors.location = 'Put a pin on the map where the place is.';
    if (Object.keys(errors).length) return showErrors(errors);

    var data = new FormData();
    data.append('type', state.type);
    data.append('lat', state.pin.lat.toFixed(6));
    data.append('lng', state.pin.lng.toFixed(6));
    FIELDS.forEach(function (f) { data.append(f, $(f).value); });
    var keep = [];
    state.photos.forEach(function (p, i) {
      if (p.id) keep.push(p.id);
      else data.append('photos', p.blob, 'photo-' + (i + 1) + '.jpg');
    });
    if (editId) data.append('keep_photos', keep.join(','));

    var b = $('submit');
    b.disabled = true;
    b.textContent = editId ? 'Saving…' : 'Sending…';
    var r = await App.api(editId ? 'PUT' : 'POST', editId ? '/api/listings/' + editId : '/api/listings', data);
    b.disabled = false;
    b.textContent = editId ? 'Save and send for review' : 'Send for review';
    if (r.ok) {
      App.flash(editId ? 'Saved. It goes back to the admin for review.' : 'Sent for review. It shows on the map once the admin approves it.');
      location.href = '/mine';
      return;
    }
    if (r.status === 400 && r.data.errors) return showErrors(r.data.errors);
    var alert = $('form-alert');
    alert.textContent = r.status === 401 ? 'You are signed out. Sign in again, then post the place.' : (r.data.error || 'Something went wrong. Try again.');
    alert.hidden = false;
  });

  // ---------- edit mode ----------
  if (editing) {
    var l = editing;
    $('heading').textContent = 'Edit your place';
    $('subheading').textContent = 'Changes go back to the admin before they show on the map.';
    $('submit').textContent = 'Save and send for review';
    form.querySelector('input[name=type][value="' + l.type + '"]').checked = true;
    FIELDS.forEach(function (f) { if (l[f] !== null && l[f] !== undefined) $(f).value = l[f]; });
    ADDRESS.forEach(function (f) { typed[f] = $(f).value.trim() !== ''; }); // the saved address is the owner's own
    $('description').dispatchEvent(new Event('input'));
    state.photos = l.photos.map(function (p) { return { id: p.id, url: p.url }; });
    applyType(l.type);
    setPin([l.lat, l.lng], 'saved', 17);
  }

  renderPhotos();
})();
