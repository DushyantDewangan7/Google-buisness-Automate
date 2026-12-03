/* Public map: approved listings as painted boards; tap one for its details. */
(async function () {
  'use strict';
  var el = App.el;
  var me = await App.loadMe();
  App.header('map');
  App.showFlash();

  var map = L.map('map', { zoomControl: false, minZoom: 4 }).setView(App.DEFAULT_CENTER, 13);
  App.tiles(map);
  L.control.zoom({ position: 'bottomright' }).addTo(map);

  // "My location" button above the zoom buttons
  var Locate = L.Control.extend({
    options: { position: 'bottomright' },
    onAdd: function () {
      var b = el('button', { class: 'locate', type: 'button', title: 'Show my location', 'aria-label': 'Show my location' });
      b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>';
      L.DomEvent.disableClickPropagation(b);
      b.addEventListener('click', function () {
        if (!navigator.geolocation) return App.toast('This browser cannot share your location.');
        navigator.geolocation.getCurrentPosition(
          function (p) { map.setView([p.coords.latitude, p.coords.longitude], 16); },
          function () { App.toast('Location is off. Allow location for this site, or move the map by hand.'); },
          { enableHighAccuracy: true, timeout: 10000 }
        );
      });
      return b;
    },
  });
  map.addControl(new Locate());

  var container = map.getContainer();
  function zoomClass() { container.classList.toggle('zoomed-out', map.getZoom() < 14); }
  map.on('zoomend', zoomClass);
  zoomClass();

  var res = await App.api('GET', '/api/listings');
  var listings = res.ok ? res.data.listings : [];
  var markers = new Map();
  var layer = L.layerGroup().addTo(map);
  var selectedId = null;

  listings.forEach(function (l) {
    var m = L.marker([l.lat, l.lng], { icon: App.pinIcon(l), title: l.title, alt: l.title, keyboard: true, riseOnHover: true });
    m.on('click', function () { openSheet(l); });
    m.on('keypress', function (e) { if (e.originalEvent.key === 'Enter') openSheet(l); });
    markers.set(l.id, { marker: m, listing: l });
    m.addTo(layer);
  });

  // ---------- filters ----------
  var filter = 'all';
  var filtersBox = document.getElementById('filters');
  function count(type) { return listings.filter(function (l) { return type === 'all' || l.type === type; }).length; }
  function renderFilters() {
    var opts = [['all', 'All']].concat(Object.keys(App.TYPES).map(function (t) { return [t, App.TYPES[t].filter]; }));
    filtersBox.replaceChildren.apply(filtersBox, opts.map(function (o) {
      return el('button', {
        type: 'button', 'aria-pressed': String(filter === o[0]),
        onclick: function () { filter = o[0]; applyFilter(); renderFilters(); },
      }, o[0] === 'all' ? null : el('span', { class: 'swatch ' + o[0], 'aria-hidden': 'true' }), o[1], el('span', { class: 'count', text: String(count(o[0])) }));
    }));
  }
  function applyFilter() {
    markers.forEach(function (m) {
      var show = filter === 'all' || m.listing.type === filter;
      if (show && !layer.hasLayer(m.marker)) layer.addLayer(m.marker);
      if (!show && layer.hasLayer(m.marker)) layer.removeLayer(m.marker);
    });
    if (selectedId && filter !== 'all' && markers.get(selectedId) && markers.get(selectedId).listing.type !== filter) closeSheet();
  }
  renderFilters();

  // ---------- empty / error note ----------
  var note = document.getElementById('map-note');
  if (!res.ok) {
    note.replaceChildren(el('p', { text: res.data.error || 'The map could not load places. Reload the page.' }));
    note.hidden = false;
  } else if (!listings.length) {
    note.replaceChildren(
      el('p', null, el('strong', { text: 'No places on the map yet.' }), el('br'), 'Shops, homes for rent and other places show here once they are approved.'),
      el('a', { class: 'button', href: '/post', text: 'Post the first place' }));
    note.hidden = false;
  }

  // ---------- details sheet ----------
  var sheet = document.getElementById('sheet');

  function setSelected(id) {
    if (selectedId && markers.get(selectedId)) {
      var old = markers.get(selectedId).marker;
      if (old._icon) old._icon.classList.remove('selected');
      old.setZIndexOffset(0);
    }
    selectedId = id;
    if (id && markers.get(id)) {
      var m = markers.get(id).marker;
      if (m._icon) m._icon.classList.add('selected');
      m.setZIndexOffset(1000);
    }
  }

  function openSheet(l) {
    setSelected(l.id);
    var t = App.TYPES[l.type];
    var details = [];
    if (l.type === 'home') {
      details.push(el('p', { class: 'price', text: App.rupees(l.rent) + ' a month' }));
      if (l.bedrooms !== null && l.bedrooms !== undefined) details.push(el('p', { class: 'meta', text: l.bedrooms === 0 ? 'Single room' : l.bedrooms + (l.bedrooms === 1 ? ' bedroom' : ' bedrooms') }));
    } else {
      var bits = [l.category, l.type === 'shop' ? l.hours : null].filter(Boolean);
      if (bits.length) details.push(el('p', { class: 'meta', text: bits.join(', ') }));
    }

    var contact = el('div', { class: 'contact' });
    if (l.phone) {
      contact.append(
        el('a', { class: 'button', href: App.telLink(l.phone), text: 'Call' }),
        el('a', { class: 'button quiet', href: App.whatsappLink(l.phone), target: '_blank', rel: 'noopener', text: 'WhatsApp' }));
    }
    contact.append(el('a', { class: 'button quiet wide', href: App.directionsLink(l), target: '_blank', rel: 'noopener', text: 'Get directions' }));

    var gallery = el('div', { class: 'gallery' }, l.photos.map(function (p, i) {
      return el('img', { src: p.url, alt: i === 0 ? 'Photo of ' + l.title : 'Photo ' + (i + 1) + ' of ' + l.title, loading: i ? 'lazy' : null });
    }));

    sheet.replaceChildren(
      el('button', { class: 'sheet-close', type: 'button', 'aria-label': 'Close', text: '×', onclick: closeSheet }),
      gallery);
    if (l.photos.length > 1) sheet.append(el('p', { class: 'gallery-count', text: l.photos.length + ' photos — swipe to see more' }));
    sheet.append(
      el('div', { class: 'sheet-body' },
        el('div', null, el('span', { class: 'board ' + l.type }, el('span', { text: t.label }))),
        el('h2', { text: l.title }),
        details,
        el('p', { class: 'address' }, App.address(l), l.landmark ? el('small', { text: l.landmark }) : null),
        l.description ? el('p', { class: 'description', text: l.description }) : null,
        contact));
    sheet.classList.add('open');
    document.body.classList.add('sheet-open');
    sheet.scrollTop = 0;
    keepVisible(L.latLng(l.lat, l.lng));
    var url = new URL(location.href);
    url.searchParams.set('place', l.id);
    history.replaceState(null, '', url);
  }

  /** If the pin would sit under the panel (side panel on wide screens, bottom sheet on phones), pan it into the open part. */
  function keepVisible(latlng) {
    var size = map.getSize();
    var wide = window.innerWidth > 760;
    var free = wide
      ? L.bounds([0, 0], [size.x - sheet.offsetWidth - 32, size.y])
      : L.bounds([0, 0], [size.x, size.y - sheet.offsetHeight]);
    if (free.max.x < 120 || free.max.y < 120) return;
    var safe = L.bounds(free.min.add([40, 70]), free.max.subtract([40, 20]));
    var p = map.latLngToContainerPoint(latlng);
    if (!safe.contains(p)) map.panBy(p.subtract(free.getCenter()), { animate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches });
  }

  function closeSheet() {
    sheet.classList.remove('open');
    document.body.classList.remove('sheet-open');
    setSelected(null);
    var url = new URL(location.href);
    url.searchParams.delete('place');
    history.replaceState(null, '', url);
  }

  map.on('click', function () { if (sheet.classList.contains('open')) closeSheet(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && sheet.classList.contains('open')) closeSheet(); });

  // ---------- first view ----------
  var wanted = Number(new URLSearchParams(location.search).get('place'));
  if (wanted && markers.get(wanted)) {
    var w = markers.get(wanted).listing;
    map.setView([w.lat, w.lng], 17);
    openSheet(w);
  } else if (listings.length) {
    map.fitBounds(L.latLngBounds(listings.map(function (l) { return [l.lat, l.lng]; })), { padding: [60, 60], maxZoom: 16 });
  }
})();
