/* Google Business: connected Google accounts; one business at a time (reviews, auto-reply by star rating,
   offers and updates, verification); and putting an approved LaneMap place on Google Maps. */
(async function () {
  'use strict';
  var el = App.el;
  var me = await App.loadMe();
  App.header('business');
  App.showFlash();
  var content = document.getElementById('content');
  if (!me.user) return App.signInPanel(content, 'manage your Google Business');

  var params = new URLSearchParams(location.search);
  if (params.get('connected') === '1') App.toast('Google Business is connected.');
  if (params.get('connect') === 'cancelled') App.toast('Connecting was cancelled. Nothing was changed.');
  if (params.has('connected') || params.has('connect')) {
    history.replaceState(null, '', '/business' + (params.get('listing') ? '?listing=' + encodeURIComponent(params.get('listing')) : ''));
  }

  var MAX_REPLY = 4000;
  var MAX_POST = 1500;
  var SAMPLE = { name: 'Lakshmi Devi', first: 'Lakshmi' };
  var SUGGEST = {
    5: 'Thank you {first_name} for the 5-star review! We are happy you liked {business}. See you again soon.',
    4: 'Thank you {first_name} for your review. We are glad you visited {business}. Tell us what would make it five stars next time.',
    3: 'Thank you {first_name} for your feedback. We want to do better: please tell us what we can improve at {business}.',
    2: 'Sorry {first_name}, we are sorry your visit was not good. Please call us so we can set it right.',
    1: 'Sorry {first_name}, this is not how we want anyone to feel at {business}. Please call us and we will fix it.',
    all: 'Thank you {first_name} for reviewing {business}. We read every review, and it helps us do better.',
  };
  var METHOD = { SMS: 'Text message', PHONE_CALL: 'Phone call', EMAIL: 'Email', ADDRESS: 'Postcard' };
  var BUTTONS = [['', 'No button'], ['LEARN_MORE', 'Learn more'], ['BOOK', 'Book'], ['ORDER', 'Order online'], ['SHOP', 'Buy'], ['SIGN_UP', 'Sign up'], ['CALL', 'Call now']];
  var TABS = [['reviews', 'Reviews'], ['auto', 'Auto-reply'], ['posts', 'Offers & updates'], ['verify', 'Verification']];
  var VSTATE = { verified: 'approved', pending: 'pending', waiting: 'pending', unverified: 'pending', conflict: 'rejected', suspended: 'rejected' };

  var data = null; // GET /api/business
  var current = null; // the business on screen
  var tab = 'reviews';
  var tabsEl = null;
  var body = null; // the tab panel
  var seq = 0; // the newest tab load; older loads drop their answers
  var uid = 0;

  // ---------- small helpers ----------

  function qs(o) { return new URLSearchParams(o).toString(); }
  function where() { return { connection: current.connection, location: current.name }; }
  function keyOf(l) { return l.connection + '|' + l.name; }
  function stale(t) { return t !== seq; }
  function loading(text) { return el('p', { class: 'loading', text: text }); }
  function alertBox(text) { return el('p', { class: 'form-alert', role: 'alert', text: text }); }
  function dateTime(iso) {
    return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  }
  function today() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  /** Links that come from Google are used only when they are ordinary web addresses. */
  function webUrl(u) { return /^https?:\/\//i.test(String(u || '')) ? u : null; }
  function remember(l) { try { localStorage.setItem('lanemap.business', keyOf(l)); } catch (e) { /* private mode */ } }
  function remembered() { try { return localStorage.getItem('lanemap.business'); } catch (e) { return null; } }

  function busy(btn, on, text) {
    if (on) { btn.dataset.label = btn.textContent; btn.textContent = text; btn.disabled = true; }
    else { btn.textContent = btn.dataset.label || btn.textContent; btn.disabled = false; }
  }

  /** A button that asks for a second tap before doing something that cannot be undone. */
  function confirmButton(label, armedLabel, action) {
    var b = el('button', { class: 'button quiet', type: 'button', text: label });
    var armed = null;
    b.addEventListener('click', async function () {
      if (!armed) {
        b.textContent = armedLabel;
        b.classList.add('reject');
        armed = setTimeout(function () { armed = null; b.textContent = label; b.classList.remove('reject'); }, 4000);
        return;
      }
      clearTimeout(armed);
      armed = null;
      b.disabled = true;
      try { await action(b); } finally { b.disabled = false; b.textContent = label; b.classList.remove('reject'); }
    });
    return b;
  }

  /** Google said no: say what to do, with a link when there is one. */
  function problem(r) {
    var d = (r && r.data) || {};
    return el('div', { class: 'form-alert', role: 'alert' },
      el('p', { text: d.error || 'Something went wrong. Try again.' }),
      d.code === 'RECONNECT' ? el('p', null, el('a', { href: '/business/connect', text: 'Connect the Google account again' })) : null,
      d.code === 'API_OFF' ? el('p', null, el('a', { href: 'https://console.cloud.google.com/apis/library', target: '_blank', rel: 'noopener', text: 'Open the Google Cloud API Library' })) : null);
  }

  function field(name, label, control, hint) {
    var id = 'f-' + name + '-' + (++uid);
    control.id = id;
    if (!control.name) control.name = name;
    control.setAttribute('aria-describedby', id + '-err');
    return el('div', { class: 'field', dataset: { field: name } },
      el('label', { for: id, text: label }),
      control,
      hint ? el('span', { class: 'hint', text: hint }) : null,
      el('span', { class: 'error-text', id: id + '-err', hidden: true }));
  }

  /** Put each error under its field; returns the ones with no field, for an alert. */
  function showErrors(scope, errors) {
    scope.querySelectorAll('.field.has-error').forEach(function (f) {
      f.classList.remove('has-error');
      var e = f.querySelector('.error-text');
      if (e) e.hidden = true;
    });
    var rest = [];
    Object.keys(errors || {}).forEach(function (k) {
      var f = scope.querySelector('.field[data-field="' + k + '"]');
      var e = f && f.querySelector('.error-text');
      if (!e) { rest.push(errors[k]); return; }
      f.classList.add('has-error');
      e.textContent = errors[k];
      e.hidden = false;
    });
    var first = scope.querySelector('.field.has-error input, .field.has-error textarea, .field.has-error select');
    if (first) first.focus();
    return rest;
  }

  function choice(name, value, title, small, checked) {
    var id = 'c-' + name + '-' + value + '-' + (++uid);
    var input = el('input', { type: 'radio', name: name, id: id, value: value });
    input.checked = Boolean(checked);
    return el('div', { class: 'choice' }, input, el('label', { for: id }, el('strong', { text: title }), small ? el('small', { text: small }) : null));
  }
  function chosen(scope, name) {
    var c = scope.querySelector('input[name="' + name + '"]:checked');
    return c ? c.value : null;
  }

  function checkRow(checked, title, hint) {
    var id = 'k-' + (++uid);
    var box = el('input', { type: 'checkbox', id: id });
    box.checked = Boolean(checked);
    return { box: box, row: el('div', { class: 'check-row' }, box, el('label', { for: id }, el('strong', { text: title }), hint ? el('span', { class: 'hint', text: hint }) : null)) };
  }

  function stars(n) {
    if (!n) return el('span', { class: 'hint', text: 'No rating' });
    return el('span', { class: 'stars', role: 'img', 'aria-label': n + ' out of 5 stars' },
      '★★★★★'.slice(0, n), el('span', { class: 'off', 'aria-hidden': 'true', text: '★★★★★'.slice(0, 5 - n) }));
  }

  function reviewHead(name, n, time) {
    return el('header', { class: 'review-head' }, stars(n), el('strong', { text: name || 'A Google user' }), time ? el('span', { class: 'meta', text: App.date(time) }) : null);
  }

  // ---------- load and lay out ----------

  async function load(pick) {
    content.replaceChildren(loading('Loading your Google businesses…'));
    var r = await App.api('GET', '/api/business');
    if (!r.ok) { content.replaceChildren(problem(r)); return; }
    data = r.data;
    if (!data.ready) {
      content.replaceChildren(el('div', { class: 'panel' },
        el('h2', { text: 'Google Business is switched off' }),
        el('p', { text: data.reason }),
        el('p', { class: 'hint', text: 'Whoever runs this LaneMap needs to set TOKEN_ENCRYPTION_KEY in .env and restart it.' })));
      return;
    }
    var want = pick || remembered();
    current = data.locations.filter(function (l) { return keyOf(l) === want; })[0] || data.locations[0] || null;
    render();
  }

  function render() {
    var anyOk = data.connections.some(function (c) { return c.status === 'ok'; });
    content.replaceChildren(el('div', null,
      accountsSection(),
      data.connections.length ? businessSection() : null,
      anyOk ? addPlaceSection() : null));
    if (current) showTab(tab);
  }

  function accountsSection() {
    if (!data.connections.length) {
      return el('div', { class: 'panel connect-panel' },
        el('h2', { text: 'Connect your Google Business Profile' }),
        el('p', { text: 'Choose the Google account that manages your shop on Google Maps. LaneMap can then show your reviews and answer them, post offers and updates, and check whether Google has verified your shop.' }),
        el('a', { class: 'button big', href: '/business/connect', text: 'Connect Google Business' }),
        el('p', { class: 'hint', text: 'Google will say the app is not verified yet, because this LaneMap is still in testing. Only Google accounts added as testers can connect, and Google asks testers to connect again every 7 days.' }));
    }
    return el('section', { class: 'accounts-strip', 'aria-label': 'Connected Google accounts' },
      data.connections.map(connectionRow),
      el('p', null, el('a', { class: 'link', href: '/business/connect', text: 'Connect another Google account' })));
  }

  function connectionRow(c) {
    var broken = c.status === 'reconnect';
    return el('div', { class: 'account-row' },
      el('span', { class: 'email', text: c.email }),
      el('span', { class: 'status ' + (broken ? 'rejected' : c.error ? 'pending' : 'approved'), text: broken ? 'Needs connecting again' : c.error ? 'Problem' : 'Connected' }),
      el('span', { class: 'spacer' }),
      broken ? el('a', { class: 'button', href: '/business/connect', text: 'Connect again' }) : null,
      confirmButton('Disconnect', 'Tap again to disconnect', async function () {
        var r = await App.api('DELETE', '/api/business/connections/' + c.id);
        if (!r.ok && r.status !== 404) return App.toast(r.data.error || 'Could not disconnect. Try again.');
        App.toast('Disconnected. LaneMap no longer keeps access to ' + c.email + '.');
        load();
      }),
      c.error ? el('p', { class: 'why wide', text: c.error }) : null);
  }

  function businessSection() {
    if (!current) {
      return el('div', { class: 'empty' },
        el('h2', { text: 'No businesses on this Google account yet' }),
        el('p', { text: 'Add one of your approved LaneMap shops below, and it becomes a business on Google.' }));
    }
    var picker = null;
    if (data.locations.length > 1) {
      var select = el('select', {
        onchange: function () {
          current = data.locations.filter(function (l) { return keyOf(l) === select.value; })[0];
          remember(current);
          render();
        },
      }, data.locations.map(function (l) {
        return el('option', { value: keyOf(l), selected: keyOf(l) === keyOf(current) }, l.title + (l.address ? ' — ' + l.address : ''));
      }));
      picker = field('business', 'Business', select);
      picker.classList.add('biz-picker');
    }
    tabsEl = el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'What to manage', onkeydown: tabKeys }, TABS.map(function (t) {
      return el('button', {
        type: 'button', role: 'tab', id: 'tab-' + t[0], 'aria-controls': 'tab-panel', dataset: { tab: t[0] }, text: t[1],
        onclick: function () { showTab(t[0]); },
      });
    }));
    body = el('div', { id: 'tab-panel', role: 'tabpanel', class: 'tab-panel' });
    return el('section', { class: 'business' }, picker, businessCard(), tabsEl, body);
  }

  function businessCard() {
    return el('div', { class: 'biz-card' },
      el('div', null, el('span', { class: 'board shop' }, el('span', { text: current.category || 'Business' }))),
      el('h2', { text: current.title }),
      current.address ? el('p', { class: 'meta', text: current.address }) : null,
      el('p', { class: 'biz-links' },
        webUrl(current.mapsUri)
          ? el('a', { href: webUrl(current.mapsUri), target: '_blank', rel: 'noopener', text: 'Open on Google Maps' })
          : el('span', { class: 'hint', text: 'No Google Maps link yet: Google adds one after it is verified, which can take a few days.' }),
        el('span', { class: 'hint', text: 'Managed by ' + current.connectionEmail })));
  }

  function tabKeys(e) {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    var keys = TABS.map(function (t) { return t[0]; });
    var next = keys[(keys.indexOf(tab) + (e.key === 'ArrowRight' ? 1 : keys.length - 1)) % keys.length];
    showTab(next);
    document.getElementById('tab-' + next).focus();
  }

  function showTab(k) {
    tab = k;
    var t = ++seq;
    tabsEl.querySelectorAll('[role=tab]').forEach(function (b) {
      var on = b.dataset.tab === k;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    body.setAttribute('aria-labelledby', 'tab-' + k);
    ({ reviews: showReviews, auto: showAuto, posts: showPosts, verify: showVerify })[k](t);
  }

  // ---------- reviews ----------

  async function showReviews(t) {
    body.replaceChildren(loading('Loading reviews…'));
    var r = await App.api('GET', '/api/business/reviews?' + qs(where()));
    if (stale(t)) return;
    if (!r.ok) return body.replaceChildren(problem(r));
    var d = r.data;
    var parts = [el('div', { class: 'rating-summary' },
      d.average ? el('strong', { text: Number(d.average).toFixed(1) }) : null,
      d.average ? stars(Math.round(d.average)) : null,
      el('span', { class: 'meta', text: d.total === 1 ? '1 review on Google' : d.total + ' reviews on Google' }))];
    if (d.queue.length) {
      parts.push(el('h3', { class: 'section-title', text: 'Waiting for you (' + d.queue.length + ')' }));
      parts.push(el('p', { class: 'hint', text: 'Auto-reply wrote these but did not post them. Check each one, change it if you like, then post or skip it.' }));
      d.queue.forEach(function (i) { parts.push(queueCard(i)); });
    }
    parts.push(el('h3', { class: 'section-title', text: 'Latest reviews' }));
    if (!d.reviews.length) parts.push(el('p', { class: 'hint', text: 'No reviews yet. They show here as soon as someone reviews the business on Google.' }));
    d.reviews.forEach(function (rv) { parts.push(reviewCard(rv)); });
    body.replaceChildren(el('div', null, parts));
  }

  function queueCard(i) {
    var id = 'q-' + i.id;
    var text = el('textarea', { id: id, rows: 4, maxlength: MAX_REPLY });
    text.value = i.reply || '';
    var note = el('p', { class: 'why', text: i.status === 'failed' ? 'Google did not take it: ' + (i.error || 'unknown problem') : i.reason });
    var slot = el('div');
    var post = el('button', { class: 'button approve', type: 'button', text: 'Post reply' });
    var skip = el('button', { class: 'button quiet', type: 'button', text: 'Skip' });
    post.addEventListener('click', async function () {
      busy(post, true, 'Posting…');
      var r = await App.api('POST', '/api/business/queue/' + i.id + '/approve', { reply: text.value });
      busy(post, false);
      if (!r.ok) return slot.replaceChildren(problem(r));
      App.toast('Reply posted on Google.');
      showTab('reviews');
    });
    skip.addEventListener('click', async function () {
      busy(skip, true, 'Skipping…');
      var r = await App.api('POST', '/api/business/queue/' + i.id + '/skip');
      busy(skip, false);
      if (!r.ok) return slot.replaceChildren(problem(r));
      App.toast('Skipped. Auto-reply will leave this review alone.');
      showTab('reviews');
    });
    return el('article', { class: 'review-card waiting' },
      reviewHead(i.reviewer, i.stars, i.review_time),
      i.review_text ? el('p', { class: 'review-text', text: i.review_text }) : el('p', { class: 'hint', text: 'Only stars, no written review.' }),
      note,
      el('label', { class: 'field-label', for: id, text: 'Your reply' }),
      text,
      slot,
      el('div', { class: 'row-actions' }, post, skip));
  }

  function reviewCard(rv) {
    var card = el('article', { class: 'review-card' },
      reviewHead(rv.reviewer, rv.stars, rv.created),
      rv.comment ? el('p', { class: 'review-text', text: rv.comment }) : el('p', { class: 'hint', text: 'Only stars, no written review.' }));
    if (rv.reply) {
      card.append(el('div', { class: 'owner-reply' },
        el('strong', { text: 'Your reply' }),
        el('p', { class: 'description', text: rv.reply }),
        el('div', null, confirmButton('Delete reply', 'Tap again to delete the reply', async function () {
          var r = await App.api('DELETE', '/api/business/reviews/reply?' + qs({ connection: current.connection, location: current.name, review: rv.id }));
          if (!r.ok) return App.toast(r.data.error || 'Could not delete the reply. Try again.');
          App.toast('Reply deleted from Google.');
          showTab('reviews');
        }))));
    } else if (rv.handled === 'queued' || rv.handled === 'failed') {
      card.append(el('p', { class: 'hint', text: 'Not answered yet: the reply is waiting for you above.' }));
    } else {
      card.append(replyBox(rv));
    }
    return card;
  }

  function replyBox(rv) {
    var wrap = el('div', { class: 'reply-box' });
    var open = el('button', { class: 'button quiet', type: 'button', text: 'Reply' });
    open.addEventListener('click', function () {
      var id = 'r-' + (++uid);
      var text = el('textarea', { id: id, rows: 4, maxlength: MAX_REPLY });
      var slot = el('div');
      var post = el('button', { class: 'button', type: 'button', text: 'Post reply' });
      var cancel = el('button', { class: 'button quiet', type: 'button', text: 'Cancel', onclick: function () { wrap.replaceChildren(open); open.focus(); } });
      post.addEventListener('click', async function () {
        if (!text.value.trim()) return slot.replaceChildren(alertBox('Write a reply first.'));
        busy(post, true, 'Posting…');
        var r = await App.api('POST', '/api/business/reviews/reply', {
          connection: current.connection, location: current.name, review: rv.id, reply: text.value,
          reviewer: rv.reviewer, stars: rv.stars, review_text: rv.comment, review_time: rv.created,
        });
        busy(post, false);
        if (!r.ok) return slot.replaceChildren(problem(r));
        App.toast('Reply posted on Google.');
        showTab('reviews');
      });
      wrap.replaceChildren(el('label', { class: 'field-label', for: id, text: 'Your reply to ' + (rv.reviewer || 'this review') }), text, slot, el('div', { class: 'row-actions' }, post, cancel));
      text.focus();
    });
    wrap.append(open);
    return wrap;
  }

  // ---------- auto-reply ----------

  async function showAuto(t) {
    body.replaceChildren(loading('Loading auto-reply…'));
    var r = await App.api('GET', '/api/business/rules?' + qs(where()));
    if (stale(t)) return;
    if (!r.ok) return body.replaceChildren(problem(r));
    body.replaceChildren(rulesForm(r.data.rules, r.data.autoReplyMinutes));
  }

  function rulesForm(rules, minutes) {
    var texts = { 1: '', 2: '', 3: '', 4: '', 5: '', all: '' };
    Object.keys(rules.templates || {}).forEach(function (k) { texts[k] = rules.templates[k] || ''; });
    var form = el('form', { class: 'rules', novalidate: true });

    var on = el('input', { type: 'checkbox', class: 'switch', role: 'switch', id: 'ar-on' });
    on.checked = rules.enabled;
    var onTitle = el('strong');
    var onHint = el('span', { class: 'hint' });
    function sayOn() {
      onTitle.textContent = on.checked ? 'Auto-reply is on' : 'Auto-reply is off';
      onHint.textContent = on.checked ? 'New reviews get the reply for their star rating.' : 'Switch it on to answer new reviews with the replies below.';
    }
    on.addEventListener('change', sayOn);
    sayOn();

    var modes = el('fieldset', { class: 'choices two' },
      el('legend', { class: 'visually-hidden', text: 'How to reply' }),
      choice('mode', 'per_star', 'A reply for each star rating', 'Thank 5-star reviews, say sorry on 1-star ones.', rules.mode !== 'same'),
      choice('mode', 'same', 'One reply for every review', 'The same words, whatever the stars.', rules.mode === 'same'));

    var bizName = el('input', { type: 'text', maxlength: 120, value: rules.business || current.title });
    var list = el('div', { class: 'star-list' });
    var templates = el('div', { class: 'field', dataset: { field: 'templates' } },
      list,
      el('span', { class: 'hint', text: 'You can write {first_name}, {name}, {business} or {stars}: each review gets its own.' }),
      el('span', { class: 'error-text', hidden: true }));

    function fill(text, key) {
      var v = { name: SAMPLE.name, first_name: SAMPLE.first, business: bizName.value.trim() || 'us', stars: key === 'all' ? '5' : String(key) };
      return text.replace(/\{(\w+)\}/g, function (whole, k) { return Object.prototype.hasOwnProperty.call(v, k) ? v[k] : whole; });
    }

    var previews = [];
    function starField(key) {
      var id = 'tpl-' + key + '-' + (++uid);
      var ta = el('textarea', { id: id, rows: 3, maxlength: MAX_REPLY, placeholder: SUGGEST[key] });
      ta.value = texts[key] || '';
      var counter = el('span', { class: 'counter' });
      var preview = el('p', { class: 'preview' });
      function update() {
        texts[key] = ta.value;
        counter.textContent = ta.value.length + ' / ' + MAX_REPLY;
        if (!ta.value.trim()) {
          preview.replaceChildren(key === 'all' ? 'Write a reply, or use the suggested one.' : 'Left blank: you answer ' + key + '-star reviews yourself.');
        } else {
          preview.replaceChildren(SAMPLE.name + ' would get: ', el('strong', { text: fill(ta.value, key) }));
        }
      }
      ta.addEventListener('input', update);
      previews.push(update);
      update();
      return el('div', { class: 'star-field' },
        el('label', { for: id, class: 'star-label' }, key === 'all' ? 'Reply for every review' : [stars(Number(key)), ' ' + key + '-star reviews']),
        ta,
        el('div', { class: 'field-foot' },
          el('button', { type: 'button', class: 'link', text: 'Use the suggested reply', onclick: function () { ta.value = SUGGEST[key]; update(); ta.focus(); } }),
          counter),
        preview);
    }
    function showTemplates() {
      previews = [];
      var mode = chosen(modes, 'mode');
      list.replaceChildren(el('div', null, mode === 'same' ? starField('all') : [5, 4, 3, 2, 1].map(starField)));
    }
    modes.addEventListener('change', showTemplates);
    bizName.addEventListener('input', function () { previews.forEach(function (u) { u(); }); });
    showTemplates();

    var first = checkRow(rules.review_first, 'Let me check each reply before it is posted',
      'Replies wait under Reviews until you post them. Reviews that mention a refund, the police, fraud and the like always wait for you.');
    var older = checkRow(rules.reply_older, 'Also answer reviews from before auto-reply was switched on', 'Leave this off to answer only new reviews.');

    var alerts = el('div');
    var save = el('button', { class: 'button big', type: 'submit', text: 'Save auto-reply' });
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      alerts.replaceChildren();
      var mode = chosen(modes, 'mode');
      busy(save, true, 'Saving…');
      var r = await App.api('PUT', '/api/business/rules', {
        connection: current.connection, location: current.name, business: bizName.value, mode: mode, enabled: on.checked,
        review_first: first.box.checked, reply_older: older.box.checked,
        templates: mode === 'same' ? { all: texts.all } : { 1: texts[1], 2: texts[2], 3: texts[3], 4: texts[4], 5: texts[5] },
      });
      busy(save, false);
      if (!r.ok) {
        var rest = r.data.errors ? showErrors(form, r.data.errors) : [r.data.error || 'Could not save. Try again.'];
        alerts.replaceChildren(el('div', null, rest.map(alertBox)));
        return;
      }
      current.autoReply = r.data.rules.enabled;
      App.toast(r.data.rules.enabled ? 'Saved. Auto-reply is on.' : 'Saved. Auto-reply is off.');
      showTab('auto');
    });

    var run = null;
    if (rules.enabled) {
      run = el('button', { class: 'button quiet', type: 'button', text: 'Check for new reviews now' });
      run.addEventListener('click', async function () {
        busy(run, true, 'Checking…');
        var r = await App.api('POST', '/api/business/rules/run', { connection: current.connection, location: current.name });
        busy(run, false);
        if (!r.ok) return alerts.replaceChildren(problem(r));
        var d = r.data;
        App.toast(d.posted || d.queued || d.failed
          ? d.posted + ' posted, ' + d.queued + ' waiting for you' + (d.failed ? ', ' + d.failed + ' failed' : '') + '.'
          : 'No new reviews to answer.');
        showTab(d.queued || d.failed ? 'reviews' : 'auto');
      });
    }

    form.append(
      el('div', { class: 'switch-row' }, on, el('label', { for: 'ar-on' }, onTitle, onHint)),
      modes,
      field('business', 'Business name in replies', bizName, 'Used where a reply says {business}.'),
      templates,
      first.row,
      older.row,
      alerts,
      el('div', { class: 'submit-row' },
        save,
        el('p', { class: 'hint', text: minutes > 0
          ? 'While LaneMap is running it looks for new reviews every ' + minutes + ' minutes.'
          : 'Automatic checks are off on this server. Use the button below to check.' }),
        rules.last_run_at ? el('p', { class: 'hint', text: 'Last checked ' + dateTime(rules.last_run_at) + '.' }) : null,
        rules.last_error ? alertBox('The last check did not work: ' + rules.last_error) : null,
        run));
    return form;
  }

  // ---------- offers and updates ----------

  function showPosts(t) {
    var slot = el('div', null, loading('Loading posts…'));
    body.replaceChildren(el('div', null, postForm(function () { loadPosts(slot); }), el('h3', { class: 'section-title', text: 'On Google now' }), slot));
    loadPosts(slot, t);
  }

  async function loadPosts(slot, t) {
    var r = await App.api('GET', '/api/business/posts?' + qs(where()));
    if (t && stale(t)) return;
    if (!r.ok) return slot.replaceChildren(problem(r));
    if (!r.data.posts.length) return slot.replaceChildren(el('p', { class: 'hint', text: 'Nothing posted yet.' }));
    slot.replaceChildren(el('ul', { class: 'list' }, r.data.posts.map(function (p) { return postRow(p, slot); })));
  }

  function ymd(d) { return d ? new Date(d.year, d.month - 1, d.day).toISOString() : null; }

  function postRow(p, slot) {
    var isOffer = p.topicType === 'OFFER';
    var s = (p.event && p.event.schedule) || {};
    var state = p.state === 'PROCESSING' ? 'Google is still checking it.' : p.state === 'REJECTED' ? 'Google rejected it.' : null;
    return el('li', { class: 'post-row' },
      el('div', null, el('span', { class: 'board ' + (isOffer ? 'other' : 'shop') }, el('span', { text: isOffer ? 'Offer' : p.topicType === 'EVENT' ? 'Event' : 'Update' }))),
      isOffer && p.event && p.event.title ? el('h3', { text: p.event.title }) : null,
      el('p', { class: 'description', text: p.summary }),
      isOffer && s.startDate && s.endDate ? el('p', { class: 'meta', text: App.date(ymd(s.startDate)) + ' to ' + App.date(ymd(s.endDate)) }) : null,
      p.offer && p.offer.couponCode ? el('p', null, 'Coupon code ', el('strong', { text: p.offer.couponCode })) : null,
      p.createTime ? el('p', { class: 'meta', text: 'Posted ' + App.date(p.createTime) }) : null,
      state ? el('p', { class: 'why', text: state }) : null,
      el('div', { class: 'row-actions' },
        webUrl(p.searchUrl) ? el('a', { class: 'button quiet', href: webUrl(p.searchUrl), target: '_blank', rel: 'noopener', text: 'See it on Google' }) : null,
        confirmButton('Delete', 'Tap again to delete', async function () {
          var r = await App.api('DELETE', '/api/business/posts?' + qs({ connection: current.connection, name: p.name }));
          if (!r.ok) return App.toast(r.data.error || 'Could not delete. Try again.');
          App.toast('Deleted from Google.');
          loadPosts(slot);
        })));
  }

  function postForm(onPosted) {
    var form = el('form', { class: 'post-form', novalidate: true });
    var kinds = el('fieldset', { class: 'choices two' },
      el('legend', { class: 'visually-hidden', text: 'What to post' }),
      choice('kind', 'update', 'Update', 'News: new stock, festival hours, an event.', true),
      choice('kind', 'offer', 'Offer', 'A discount with dates, and a coupon code if you have one.'));

    var title = el('input', { type: 'text', maxlength: 58 });
    var summary = el('textarea', { rows: 4, maxlength: MAX_POST });
    var counter = el('span', { class: 'counter', text: '0 / ' + MAX_POST });
    summary.addEventListener('input', function () { counter.textContent = summary.value.length + ' / ' + MAX_POST; });
    var startDate = el('input', { type: 'date', min: today() });
    var endDate = el('input', { type: 'date', min: today() });
    var startTime = el('input', { type: 'time' });
    var endTime = el('input', { type: 'time' });
    var coupon = el('input', { type: 'text', maxlength: 60, autocapitalize: 'characters' });
    var redeem = el('input', { type: 'url', inputmode: 'url', placeholder: 'https://' });
    var terms = el('textarea', { rows: 2, maxlength: MAX_POST });
    var button = el('select', null, BUTTONS.map(function (b) { return el('option', { value: b[0] }, b[1]); }));
    var url = el('input', { type: 'url', inputmode: 'url', placeholder: 'https://' });
    var photo = el('input', { type: 'url', inputmode: 'url', placeholder: 'https://' });

    var summaryField = field('summary', 'What is new?', summary);
    summaryField.append(counter);
    var offerOnly = [
      field('title', 'Offer title', title, 'Up to 58 characters, like "Diwali 20% off".'),
    ];
    var offerMore = [
      el('div', { class: 'two-col' }, field('start_date', 'Starts on', startDate), field('end_date', 'Ends on', endDate)),
      el('div', { class: 'two-col' }, field('start_time', 'From (optional)', startTime), field('end_time', 'Until (optional)', endTime)),
      field('coupon', 'Coupon code (optional)', coupon),
      field('redeem_url', 'Link to use the offer (optional)', redeem),
      field('terms', 'Terms (optional)', terms),
    ];
    var urlField = field('url', 'Button link', url, 'Where the button takes people.');
    var updateOnly = [field('button', 'Button (optional)', button), urlField];
    var photoField = field('photo_url', 'Photo link (optional)', photo, 'Google copies the photo from this address, so it must be a public https link.');

    function showKind() {
      var offer = chosen(kinds, 'kind') === 'offer';
      offerOnly.concat(offerMore).forEach(function (n) { n.hidden = !offer; });
      updateOnly.forEach(function (n) { n.hidden = offer; });
      urlField.hidden = offer || !button.value || button.value === 'CALL';
      summaryField.querySelector('label').textContent = offer ? 'Offer details' : 'What is new?';
      submit.textContent = offer ? 'Post the offer' : 'Post the update';
    }

    var alerts = el('div');
    var submit = el('button', { class: 'button big', type: 'submit' });
    kinds.addEventListener('change', showKind);
    button.addEventListener('change', showKind);

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      alerts.replaceChildren();
      var kind = chosen(kinds, 'kind');
      busy(submit, true, 'Posting…');
      var r = await App.api('POST', '/api/business/posts', {
        connection: current.connection, location: current.name, kind: kind,
        summary: summary.value, title: title.value, start_date: startDate.value, end_date: endDate.value,
        start_time: startTime.value, end_time: endTime.value, coupon: coupon.value, redeem_url: redeem.value, terms: terms.value,
        button: button.value, url: url.value, photo_url: photo.value,
      });
      busy(submit, false);
      if (!r.ok) {
        var rest = r.data.errors ? showErrors(form, r.data.errors) : [];
        alerts.replaceChildren(r.data.errors ? el('div', null, rest.map(alertBox)) : problem(r));
        return;
      }
      App.toast(kind === 'offer' ? 'Offer posted on Google.' : 'Update posted on Google.');
      form.reset();
      showErrors(form, {});
      counter.textContent = '0 / ' + MAX_POST;
      showKind();
      onPosted();
    });

    form.append(kinds, el('div', null, offerOnly), summaryField, el('div', null, offerMore), el('div', null, updateOnly), photoField, alerts, el('div', { class: 'submit-row' }, submit));
    showKind();
    return form;
  }

  // ---------- verification ----------

  async function showVerify(t) {
    body.replaceChildren(loading('Asking Google…'));
    var r = await App.api('GET', '/api/business/verification?' + qs(where()));
    if (stale(t)) return;
    if (!r.ok) return body.replaceChildren(problem(r));
    var v = r.data;
    var parts = [el('p', { class: 'verify-state' }, el('span', { class: 'status ' + (VSTATE[v.state] || 'pending'), text: v.label }))];
    if (v.state === 'verified') {
      parts.push(el('p', { text: 'Google has verified this business. It shows on Google Maps and Search, and you can manage it here.' }));
    } else if (v.state === 'pending' && v.pending) {
      parts.push(pinForm(v.pending));
      parts.push(el('h3', { class: 'section-title', text: 'No code yet?' }));
      parts.push(methodsForm(v.options, v.optionsError, true));
    } else if (v.state === 'waiting') {
      parts.push(el('p', { text: 'Nothing to do now. Google is checking the details, which can take a few days. Look here again later.' }));
    } else if (v.state === 'conflict') {
      parts.push(el('p', { text: 'Another Google account already manages this business on Google. On Google Business Profile, ask that owner for access.' }));
    } else if (v.state === 'suspended') {
      parts.push(el('p', { text: 'Google says this business breaks its guidelines. Fix the details on Google Business Profile, then ask Google to look again.' }));
    } else {
      parts.push(el('p', { text: 'Google sends a code to prove the business is yours. Choose how to get it. Once you enter the code, the business can show on Google Maps.' }));
      parts.push(methodsForm(v.options, v.optionsError, false));
    }
    body.replaceChildren(el('div', { class: 'verify' }, parts));
  }

  function pinForm(pending) {
    var form = el('form', { class: 'pin-form', novalidate: true });
    var pin = el('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 8, class: 'pin-input' });
    var how = METHOD[pending.method] ? METHOD[pending.method].toLowerCase() : 'Google';
    var alerts = el('div');
    var submit = el('button', { class: 'button big approve', type: 'submit', text: 'Verify' });
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      alerts.replaceChildren();
      busy(submit, true, 'Checking…');
      var r = await App.api('POST', '/api/business/verification/complete', {
        connection: current.connection, location: current.name, verification: pending.name, pin: pin.value,
      });
      busy(submit, false);
      if (!r.ok) return alerts.replaceChildren(problem(r));
      App.toast('Verified. Your business can now show on Google Maps.');
      load(keyOf(current));
    });
    form.append(
      field('pin', 'Code from Google', pin, 'Sent by ' + how + (pending.createTime ? ' on ' + App.date(pending.createTime) : '') + '.'
        + (pending.method === 'ADDRESS' ? ' A postcard can take up to two weeks to arrive.' : '')),
      alerts,
      submit);
    return form;
  }

  function methodsForm(options, optionsError, again) {
    if (optionsError) return alertBox(optionsError);
    if (!options || !options.length) {
      return el('p', { class: 'hint', text: 'Google offers no way to verify this business from here right now. Open Google Business Profile to see why.' });
    }
    var form = el('form', { class: 'methods', novalidate: true });
    var extras = {};
    var list = el('fieldset', { class: 'choices one' }, el('legend', { class: 'visually-hidden', text: 'How Google sends the code' }), options.map(function (o, i) {
      var text = o.method === 'SMS' ? 'To ' + o.phone
        : o.method === 'PHONE_CALL' ? 'To ' + o.phone
          : o.method === 'EMAIL' ? 'To ' + o.email
            : 'To ' + (o.address || 'the business address') + '. Takes up to two weeks.';
      return choice('method', o.method, METHOD[o.method] || o.method, text, i === 0);
    }));
    var emailUser = options.some(function (o) { return o.method === 'EMAIL' && o.email_editable; })
      ? field('email_user', 'Email name (the part before the @)', el('input', { type: 'text', maxlength: 64 })) : null;
    var contact = options.some(function (o) { return o.method === 'ADDRESS'; })
      ? field('contact_name', 'Name on the postcard (optional)', el('input', { type: 'text', maxlength: 80 })) : null;
    if (emailUser) extras.EMAIL = emailUser;
    if (contact) extras.ADDRESS = contact;
    function showExtras() {
      var m = chosen(list, 'method');
      Object.keys(extras).forEach(function (k) { extras[k].hidden = k !== m; });
    }
    list.addEventListener('change', showExtras);
    var alerts = el('div');
    var submit = el('button', { class: 'button big', type: 'submit', text: again ? 'Send a new code' : 'Send the code' });
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      alerts.replaceChildren();
      busy(submit, true, 'Asking Google…');
      var r = await App.api('POST', '/api/business/verification/start', {
        connection: current.connection, location: current.name, method: chosen(list, 'method'),
        email_user: emailUser ? emailUser.querySelector('input').value : undefined,
        contact_name: contact ? contact.querySelector('input').value : undefined,
      });
      busy(submit, false);
      if (!r.ok) return alerts.replaceChildren(problem(r));
      App.toast('Google is sending the code.');
      showTab('verify');
    });
    form.append(list, el('div', null, emailUser, contact), alerts, submit);
    showExtras();
    return form;
  }

  // ---------- an approved LaneMap place → Google Maps ----------

  function addPlaceSection() {
    var slot = el('div', null, loading('Loading your places…'));
    var section = el('section', { class: 'step add-place', id: 'add-place' },
      el('h2', { text: 'Put a place on Google Maps' }),
      el('p', { class: 'meta', text: 'Add one of your approved LaneMap places to Google as a business. Then Google asks you to verify it with a code, sent by text message, phone call, email or postcard.' }),
      slot);
    (async function () {
      var r = await App.api('GET', '/api/my/listings');
      if (!r.ok) return slot.replaceChildren(problem(r));
      var ready = r.data.listings.filter(function (l) { return l.status === 'approved' && l.type !== 'home' && !l.google_location; });
      if (!ready.length) {
        slot.replaceChildren(el('p', { class: 'hint', text: 'When the admin approves a shop or other place you posted, you can add it here. Homes for rent cannot be businesses on Google.' }));
        return;
      }
      slot.replaceChildren(addForm(ready));
      if (params.get('listing')) section.scrollIntoView({ block: 'start' });
    })();
    return section;
  }

  function stateFromPincode(pin) {
    var p = String(pin || '');
    if (/^50/.test(p)) return 'Telangana';
    if (/^5[1-3]/.test(p)) return 'Andhra Pradesh';
    return '';
  }

  function addForm(ready) {
    var form = el('form', { class: 'add-form', novalidate: true });
    var want = params.get('listing');
    var listing = el('select', null, ready.map(function (l) {
      return el('option', { value: String(l.id), selected: String(l.id) === want }, l.title + (l.city ? ', ' + l.city : ''));
    }));
    var okAccounts = data.accounts.filter(function (a) {
      return data.connections.some(function (c) { return c.id === a.connection && c.status === 'ok'; });
    });
    var account = el('select', null, okAccounts.map(function (a) {
      var email = (data.connections.filter(function (c) { return c.id === a.connection; })[0] || {}).email;
      return el('option', { value: a.connection + '|' + a.name }, (a.accountName || a.name) + (email ? ' (' + email + ')' : ''));
    }));
    var state = el('select', null, el('option', { value: '' }, 'Choose the state'), data.states.map(function (s) { return el('option', { value: s }, s); }));
    var query = el('input', { type: 'search', placeholder: 'Like hardware, tiffin, mobile repair', autocomplete: 'off' });
    var results = el('ul', { class: 'results', hidden: true });
    var category = null;
    var catNote = el('p', { class: 'hint', text: 'Type what the place is, then pick the closest category.' });
    var timer = null;

    function picked() { return ready.filter(function (l) { return String(l.id) === listing.value; })[0]; }
    function preview() {
      var l = picked();
      if (!state.value) state.value = stateFromPincode(l.pincode);
      summary.replaceChildren(el('dl', null,
        el('dt', { text: 'Name' }), el('dd', { text: l.title }),
        el('dt', { text: 'Address' }), el('dd', { text: [l.address_line, l.landmark, l.city, l.pincode].filter(Boolean).join(', ') }),
        el('dt', { text: 'Phone' }), el('dd', { text: l.phone ? '+91 ' + l.phone : 'None' }),
        el('dt', { text: 'Map pin' }), el('dd', { text: Number(l.lat).toFixed(5) + ', ' + Number(l.lng).toFixed(5) })));
      if (!query.value && l.category) { query.value = l.category; search(); }
    }

    async function search() {
      var q = query.value.trim();
      if (q.length < 2) { results.hidden = true; return; }
      var conn = account.value.split('|')[0];
      var r = await App.api('GET', '/api/business/categories?' + qs({ connection: conn, q: q }));
      if (q !== query.value.trim()) return; // typed on since
      if (!r.ok) { results.hidden = true; catNote.textContent = r.data.error || 'Could not search categories.'; return; }
      var cats = r.data.categories;
      results.hidden = !cats.length;
      catNote.textContent = cats.length ? 'Pick the closest one.' : 'Google has no category with those words. Try a simpler word, like "shop" or "store".';
      results.replaceChildren();
      cats.forEach(function (c) {
        results.append(el('li', null, el('button', {
          type: 'button', 'aria-pressed': String(Boolean(category && category.name === c.name)), text: c.displayName,
          onclick: function () {
            category = c;
            results.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.textContent === c.displayName)); });
            catNote.textContent = 'Category: ' + c.displayName;
          },
        })));
      });
    }
    query.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(search, 350); });

    var catField = el('div', { class: 'field', dataset: { field: 'category' } },
      el('label', { for: 'cat-q', text: 'Category on Google' }),
      query, catNote, results,
      el('span', { class: 'error-text', hidden: true }));
    query.id = 'cat-q';

    // with one Google account there is nothing to choose, but its errors still need a place to show
    var accountField = field('account', 'Add it to this Google account', account);
    accountField.hidden = okAccounts.length < 2;
    account.addEventListener('change', function () { if (query.value) search(); });

    var summary = el('div', { class: 'send-preview' });
    var alerts = el('div');
    var submit = el('button', { class: 'button big', type: 'submit', text: 'Add to Google Maps' });
    listing.addEventListener('change', function () { state.value = ''; category = null; query.value = ''; results.hidden = true; preview(); });

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      alerts.replaceChildren();
      var acc = account.value.split('|');
      busy(submit, true, 'Adding…');
      var r = await App.api('POST', '/api/listings/' + listing.value + '/google', {
        connection: Number(acc[0]), account: acc[1], category: category ? category.name : '', state: state.value,
      });
      busy(submit, false);
      if (!r.ok) {
        var rest = r.data.errors ? showErrors(form, r.data.errors) : [];
        alerts.replaceChildren(r.data.errors ? el('div', null, rest.map(alertBox)) : problem(r));
        return;
      }
      App.toast('Added to Google. Now verify it so it shows on Google Maps.');
      tab = 'verify';
      history.replaceState(null, '', '/business');
      params.delete('listing');
      load(r.data.location.connection + '|' + r.data.location.name);
    });

    form.append(
      field('listing', 'Place', listing),
      accountField,
      catField,
      field('state', 'State', state),
      el('h3', { class: 'field-label', text: 'Google will get' }),
      summary,
      alerts,
      el('div', { class: 'submit-row' }, submit,
        el('p', { class: 'hint', text: 'Google may take a little while to show it, and it only appears on Maps after it is verified.' })));
    preview();
    return form;
  }

  load();
})();
