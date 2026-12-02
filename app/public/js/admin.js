/* Admin review: waiting / on the map / not approved; approve, reject with a reason, take down, delete. */
(async function () {
  'use strict';
  var el = App.el;
  var me = await App.loadMe();
  App.header('admin');
  App.showFlash();
  var content = document.getElementById('content');

  if (!me.user) return App.signInPanel(content, 'review listings');
  if (!me.user.isAdmin) {
    content.replaceChildren(el('div', { class: 'panel' },
      el('h2', { text: 'This page is for the admin' }),
      el('p', { text: me.app.adminConfigured
        ? 'You are signed in as ' + me.user.email + ', which is not the admin account.'
        : 'No admin is set yet. Add ADMIN_EMAIL=<the admin’s Google email> to .env and restart the app.' }),
      el('a', { class: 'button', href: '/', text: 'Back to the map' })));
    return;
  }

  var TABS = [
    { status: 'pending', label: 'Waiting' },
    { status: 'approved', label: 'On the map' },
    { status: 'rejected', label: 'Not approved' },
  ];
  var QUICK = ['The photo is not clear.', 'The pin is in the wrong place.', 'Some details are missing.', 'This looks like spam.', 'This place has closed.'];
  var current = 'pending';
  var data = {};
  var maps = [];

  async function loadAll() {
    var rs = await Promise.all(TABS.map(function (t) { return App.api('GET', '/api/admin/listings?status=' + t.status); }));
    rs.forEach(function (r, i) { data[TABS[i].status] = r.ok ? r.data.listings : []; });
    render();
  }

  function render() {
    maps.forEach(function (m) { m.remove(); });
    maps = [];
    var tabs = el('div', { class: 'tabs', role: 'tablist' }, TABS.map(function (t) {
      return el('button', {
        type: 'button', role: 'tab', 'aria-selected': String(current === t.status),
        onclick: function () { current = t.status; render(); },
      }, t.label + ' (' + data[t.status].length + ')');
    }));
    var rows = data[current];
    var body = rows.length
      ? el('div', { role: 'tabpanel' }, rows.map(item))
      : el('div', { class: 'empty' }, el('p', { text: current === 'pending' ? 'Nothing is waiting. New places show up here.' : 'Nothing here.' }));
    content.replaceChildren(tabs, body);
    rows.forEach(function (l) {
      var box = document.getElementById('mini-' + l.id);
      var m = L.map(box, { zoomControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false, boxZoom: false, keyboard: false, touchZoom: false })
        .setView([l.lat, l.lng], 16);
      App.tiles(m);
      L.marker([l.lat, l.lng], { icon: App.pinIcon(l), interactive: false, keyboard: false }).addTo(m);
      maps.push(m);
    });
  }

  function details(l) {
    var pairs = [
      ['Kind', App.TYPES[l.type].label],
      l.type === 'home' ? ['Rent', App.rupees(l.rent) + ' a month'] : null,
      l.type === 'home' && l.bedrooms !== null ? ['Bedrooms', l.bedrooms === 0 ? 'Single room' : String(l.bedrooms)] : null,
      l.category ? [l.type === 'shop' ? 'Sells' : 'What it is', l.category] : null,
      l.hours ? ['Hours', l.hours] : null,
      ['Address', App.address(l) + (l.landmark ? ' (' + l.landmark + ')' : '')],
      l.phone ? ['Phone', '+91 ' + l.phone] : null,
      ['Posted by', (l.owner.name || 'Someone') + ', ' + l.owner.email],
      ['Updated', App.date(l.updated_at)],
    ].filter(Boolean);
    return el('dl', null, pairs.map(function (p) { return [el('dt', { text: p[0] }), el('dd', { text: p[1] })]; }));
  }

  function rejectForm(l, verb) {
    var box = el('div', { class: 'reject-form', hidden: true });
    var area = el('textarea', { 'aria-label': 'Reason for the owner', maxlength: '300', placeholder: 'Tell the owner what to fix, in one line.' });
    var err = el('p', { class: 'error-text', hidden: true });
    var send = el('button', { class: 'button reject', type: 'button', text: verb === 'down' ? 'Take down with this reason' : 'Reject with this reason' });
    send.addEventListener('click', async function () {
      send.disabled = true;
      var r = await App.api('POST', '/api/admin/listings/' + l.id + '/reject', { reason: area.value });
      send.disabled = false;
      if (r.status === 400 && r.data.errors) { err.textContent = r.data.errors.reason; err.hidden = false; return; }
      if (!r.ok) return App.toast(r.data.error || 'Could not save. Try again.');
      App.toast(verb === 'down' ? 'Taken down. The owner can see your reason.' : 'Not approved. The owner can see your reason.');
      loadAll();
    });
    box.append(
      el('div', { class: 'quick-reasons' }, QUICK.map(function (q) {
        return el('button', { type: 'button', text: q, onclick: function () { area.value = q; area.focus(); } });
      })),
      area, err, send);
    return box;
  }

  function item(l) {
    var actions = el('div', { class: 'row-actions' });
    var reject = null;
    if (l.status === 'pending') {
      var approve = el('button', { class: 'button approve', type: 'button', text: 'Approve' });
      approve.addEventListener('click', async function () {
        approve.disabled = true;
        var r = await App.api('POST', '/api/admin/listings/' + l.id + '/approve');
        if (!r.ok) { approve.disabled = false; return App.toast(r.data.error || 'Could not approve. Try again.'); }
        App.toast('Approved. It is on the map now.');
        loadAll();
      });
      reject = rejectForm(l, 'reject');
      actions.append(approve, el('button', { class: 'button reject', type: 'button', text: 'Reject…', onclick: function () { reject.hidden = !reject.hidden; } }));
    } else if (l.status === 'approved') {
      reject = rejectForm(l, 'down');
      actions.append(
        el('a', { class: 'button quiet', href: '/?place=' + l.id, text: 'See it on the map' }),
        el('button', { class: 'button reject', type: 'button', text: 'Take down…', onclick: function () { reject.hidden = !reject.hidden; } }));
    } else {
      var del = el('button', { class: 'button quiet', type: 'button', text: 'Delete for good' });
      var armed = null;
      del.addEventListener('click', async function () {
        if (!armed) {
          del.textContent = 'Tap again to delete';
          armed = setTimeout(function () { armed = null; del.textContent = 'Delete for good'; }, 4000);
          return;
        }
        clearTimeout(armed);
        var r = await App.api('DELETE', '/api/listings/' + l.id);
        if (!r.ok) return App.toast(r.data.error || 'Could not delete. Try again.');
        App.toast('Deleted.');
        loadAll();
      });
      actions.append(del);
    }

    return el('article', { class: 'review', 'aria-label': l.title },
      el('div', null,
        el('div', { class: 'photos' }, l.photos.map(function (p, i) { return el('img', { src: p.url, alt: 'Photo ' + (i + 1) + ' of ' + l.title }); })),
        el('h2', { text: l.title, class: 'gap-top' }),
        l.description ? el('p', { class: 'description', text: l.description }) : null,
        l.status === 'rejected' && l.reject_reason ? el('p', { class: 'reason' }, el('strong', { text: 'Reason given: ' }), l.reject_reason) : null,
        details(l),
        actions,
        reject),
      el('div', { class: 'mini-map', id: 'mini-' + l.id, 'aria-label': 'Where it is' }));
  }

  loadAll();
})();
