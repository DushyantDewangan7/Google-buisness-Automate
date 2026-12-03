/* My places: each listing with its review status, and what to do next. */
(async function () {
  'use strict';
  var el = App.el;
  var me = await App.loadMe();
  App.header('mine');
  App.showFlash();
  var content = document.getElementById('content');
  if (!me.user) return App.signInPanel(content, 'see your places');

  var STATUS = {
    pending: { text: 'Waiting for review', note: 'The admin will check it soon.' },
    approved: { text: 'On the map', note: null },
    rejected: { text: 'Not approved', note: null },
  };

  async function load() {
    var r = await App.api('GET', '/api/my/listings');
    if (!r.ok) {
      content.replaceChildren(el('p', { class: 'form-alert', text: r.data.error || 'Could not load your places. Reload the page.' }));
      return;
    }
    var rows = r.data.listings;
    if (!rows.length) {
      content.replaceChildren(el('div', { class: 'empty' },
        el('h2', { text: 'You have not posted anything yet' }),
        el('p', { text: 'Add a shop, a home for rent or any other place. It takes about two minutes.' }),
        el('a', { class: 'button big', href: '/post', text: 'Post a place' })));
      return;
    }
    content.replaceChildren(el('ul', { class: 'list' }, rows.map(row)));
  }

  function row(l) {
    var s = STATUS[l.status];
    var actions = el('div', { class: 'row-actions' });
    if (l.status === 'approved') actions.append(el('a', { class: 'button quiet', href: '/?place=' + l.id, text: 'See it on the map' }));
    if (l.status === 'approved' && l.type !== 'home') {
      actions.append(l.google_location
        ? el('a', { class: 'button quiet', href: '/business', text: 'Manage on Google' })
        : el('a', { class: 'button', href: '/business?listing=' + l.id, text: 'Put on Google Maps' }));
    }
    actions.append(el('a', {
      class: l.status === 'rejected' ? 'button' : 'button quiet', href: '/post?id=' + l.id,
      text: l.status === 'rejected' ? 'Fix and send again' : 'Edit',
    }));
    var del = el('button', { class: 'button quiet', type: 'button', text: 'Delete' });
    var armed = null;
    del.addEventListener('click', async function () {
      if (!armed) {
        del.textContent = 'Tap again to delete';
        del.classList.add('reject');
        armed = setTimeout(function () { armed = null; del.textContent = 'Delete'; del.classList.remove('reject'); }, 4000);
        return;
      }
      clearTimeout(armed);
      del.disabled = true;
      var r = await App.api('DELETE', '/api/listings/' + l.id);
      if (r.ok) { App.toast('Deleted.'); load(); } else { del.disabled = false; App.toast(r.data.error || 'Could not delete. Try again.'); }
    });
    actions.append(del);

    return el('li', { class: 'place-row' },
      l.photos[0] ? el('img', { class: 'thumb', src: l.photos[0].url, alt: '' }) : el('span', { class: 'thumb' }),
      el('div', { class: 'place-main' },
        // homes show their To-Let board (it carries the rent); others show their kind, since the name is the heading below
        el('div', null, l.type === 'home' ? App.board(l) : el('span', { class: 'board ' + l.type }, el('span', { text: App.TYPES[l.type].label }))),
        el('h3', { text: l.title }),
        el('p', { class: 'meta', text: App.address(l) }),
        el('p', null, el('span', { class: 'status ' + l.status, text: s.text }), s.note ? el('span', { class: 'hint', text: ' — ' + s.note }) : null),
        l.status === 'rejected' && l.reject_reason ? el('p', { class: 'reason' }, el('strong', { text: 'Admin: ' }), l.reject_reason) : null,
        actions));
  }

  load();
})();
