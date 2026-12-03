/* Shared helpers for every page: DOM building, API calls, the header, boards, toasts. */
(function () {
  'use strict';

  var App = {};

  /** el('a', { class: 'x', href: '/', text: 'Hi', onclick: fn }, child...) — text is never parsed as HTML. */
  App.el = function (tag, attrs) {
    var node = document.createElement(tag);
    var a = attrs || {};
    Object.keys(a).forEach(function (k) {
      var v = a[k];
      if (v === undefined || v === null || v === false) return;
      if (k === 'text') node.textContent = v;
      else if (k === 'class') node.className = v;
      else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.keys(v).forEach(function (d) { node.dataset[d] = v[d]; });
      else node.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) addChild(node, arguments[i]);
    return node;
  };
  /** Children may be nodes, text, or arrays of them nested to any depth; null/undefined/false are skipped. */
  function addChild(node, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(function (x) { addChild(node, x); });
    else node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  var el = App.el;

  App.api = async function (method, url, body) {
    var opts = { method: method, headers: {}, credentials: 'same-origin' };
    if (body instanceof FormData) opts.body = body;
    else if (body !== undefined) { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
    var res;
    try {
      res = await fetch(url, opts);
    } catch (e) {
      return { ok: false, status: 0, data: { error: 'No connection. Check the internet and try again.' } };
    }
    var data = {};
    try { data = await res.json(); } catch (e) { /* empty body */ }
    return { ok: res.ok, status: res.status, data: data };
  };

  App.me = null;
  App.loadMe = async function () {
    var r = await App.api('GET', '/api/me');
    App.me = r.ok ? r.data : { user: null, app: { name: 'LaneMap', tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', types: {}, maxPhotos: 5 } };
    document.title = document.title.replace('LaneMap', App.me.app.name);
    return App.me;
  };

  App.signInUrl = function (next) {
    return '/auth/google?next=' + encodeURIComponent(next || location.pathname + location.search);
  };

  App.signOut = async function () {
    await App.api('POST', '/auth/logout');
    App.flash('You are signed out.');
    location.href = '/';
  };

  /** Header: brand board, links, "Post a place", account menu. */
  App.header = function (current) {
    var bar = document.getElementById('topbar');
    var me = App.me;
    var user = me.user;
    var nav = el('nav', { 'aria-label': 'Main' });
    if (user) {
      nav.append(el('a', { class: 'navlink', href: '/mine', 'aria-current': current === 'mine' ? 'page' : null, text: 'My places' }));
      nav.append(el('a', { class: 'navlink', href: '/business', 'aria-current': current === 'business' ? 'page' : null, text: 'Google Business' }));
      if (user.isAdmin) nav.append(el('a', { class: 'navlink', href: '/admin', 'aria-current': current === 'admin' ? 'page' : null, text: 'Review' }));
    }
    if (current !== 'post') nav.append(el('a', { class: 'button post-link', href: '/post', text: 'Post a place' }));

    var account;
    if (user) {
      var avatar = user.picture
        ? el('img', { class: 'avatar', src: user.picture, alt: '', referrerpolicy: 'no-referrer' })
        : el('span', { class: 'avatar', 'aria-hidden': 'true', text: (user.name || user.email).trim().charAt(0).toUpperCase() });
      var menu = el('div', { class: 'menu', id: 'account-menu', hidden: true },
        el('div', { class: 'who' }, el('strong', { text: user.name || 'Signed in' }), el('small', { text: user.email })),
        el('a', { href: '/mine', text: 'My places' }),
        el('a', { href: '/business', text: 'Google Business' }),
        user.isAdmin ? el('a', { href: '/admin', text: 'Review listings' }) : null,
        el('button', { type: 'button', text: 'Sign out', onclick: App.signOut }));
      var toggle = el('button', {
        class: 'avatar-button', type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-controls': 'account-menu',
        onclick: function () {
          var open = menu.hidden;
          menu.hidden = !open;
          toggle.setAttribute('aria-expanded', String(open));
        },
      }, avatar, el('span', { class: 'name', text: (user.name || '').split(' ')[0] }), el('span', { class: 'visually-hidden', text: 'Account menu' }));
      document.addEventListener('click', function (e) {
        if (!menu.hidden && !account.contains(e.target)) { menu.hidden = true; toggle.setAttribute('aria-expanded', 'false'); }
      });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && !menu.hidden) { menu.hidden = true; toggle.setAttribute('aria-expanded', 'false'); toggle.focus(); }
      });
      account = el('div', { class: 'account' }, toggle, menu);
    } else {
      account = el('a', { class: 'button quiet', href: App.signInUrl() },
        el('span', { class: 'long', text: 'Sign in with Google' }),
        el('span', { class: 'short', text: 'Sign in' }));
    }

    bar.replaceChildren(
      el('a', { class: 'board brand', href: '/', 'aria-label': me.app.name + ' — map' }, el('span', { text: me.app.name })),
      el('span', { class: 'spacer' }),
      nav,
      account
    );
  };

  // ---------- messages ----------

  var toastTimer;
  App.toast = function (message) {
    var t = document.querySelector('.toast');
    if (!t) {
      t = el('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
      document.body.append(t);
    }
    t.textContent = message;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 5000);
  };
  /** Show a message on the next page (after a redirect). */
  App.flash = function (message) {
    try { sessionStorage.setItem('flash', message); } catch (e) { /* private mode */ }
  };
  App.showFlash = function () {
    var params = new URLSearchParams(location.search);
    if (params.get('signin') === 'cancelled') App.toast('Sign-in was cancelled.');
    try {
      var m = sessionStorage.getItem('flash');
      if (m) { sessionStorage.removeItem('flash'); App.toast(m); }
    } catch (e) { /* private mode */ }
  };

  /** A page that needs sign-in: show why and a button, instead of a surprise redirect. */
  App.signInPanel = function (container, what) {
    container.replaceChildren(el('div', { class: 'panel' },
      el('h2', { text: 'Sign in to ' + what }),
      el('p', { text: 'Use your Google account. We only see your name and email address.' }),
      el('a', { class: 'button big', href: App.signInUrl(), text: 'Sign in with Google' })));
  };

  // ---------- listings ----------

  App.TYPES = {
    shop: { label: 'Shop', filter: 'Shops' },
    home: { label: 'Home for rent', filter: 'To-Let' },
    other: { label: 'Other place', filter: 'Other' },
  };

  App.rupees = function (n) {
    return '₹' + Number(n).toLocaleString('en-IN');
  };

  /** What the painted board says: homes show the To-Let board with the rent; others show their name. */
  App.boardText = function (l) {
    if (l.type === 'home') return 'TO-LET' + (l.rent ? ' ' + App.rupees(l.rent) : '');
    return l.title || 'Your place';
  };

  App.board = function (l) {
    return el('span', { class: 'board ' + (l.type || 'shop') }, el('span', { text: App.boardText(l) }));
  };

  /** Leaflet icon: a board on a post (and a dot for zoomed-out views). */
  App.pinIcon = function (l, extraClass) {
    var html = el('div', null, App.board(l), el('span', { class: 'dot ' + (l.type || 'shop') }));
    return L.divIcon({ className: 'pin' + (extraClass ? ' ' + extraClass : ''), html: html, iconSize: [0, 0], iconAnchor: [0, 0] });
  };

  App.tiles = function (map) {
    L.tileLayer(App.me.app.tileUrl, {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
  };

  App.address = function (l) {
    return [l.address_line, l.city, l.pincode].filter(Boolean).join(', ');
  };
  App.telLink = function (phone) { return 'tel:+91' + phone; };
  App.whatsappLink = function (phone) { return 'https://wa.me/91' + phone; };
  App.directionsLink = function (l) { return 'https://www.google.com/maps/dir/?api=1&destination=' + l.lat + ',' + l.lng; };
  App.date = function (iso) {
    return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));
  };

  App.DEFAULT_CENTER = [16.5062, 80.648]; // Vijayawada
  window.App = App;
})();
