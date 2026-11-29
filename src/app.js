/* polaris by Gugui — app. Vanilla, one file, local-first. */
(function () {
  'use strict';
  var C = PolarisCore;
  var KEY = 'polaris.v1', TOKEN_KEY = 'polaris.gh.token', VERSION = '1.0.0';
  var S, $app, route = { name: 'home', arg: '' }, ui = { topicTab: 'start', inboxFilter: 'proposed', vaultFilter: 'all', logFilter: 'all', capture: null };

  // ---------- storage adapter ----------
  // The record lives in IndexedDB (room for a big import). Reads are served from memory so the rest of the app stays
  // synchronous; writes are queued and always carry the newest copy. Older devices keep their data: on first launch the
  // old localStorage copy is moved into IndexedDB, checked, and only then removed. If IndexedDB is not available the
  // adapter falls back to localStorage exactly as before.
  var IDB_NAME = 'polaris-open', IDB_STORE = 'kv', SNAP_KEY = 'polaris.snapshot';
  var idbP = null;
  function idb() {
    if (idbP) return idbP;
    idbP = new Promise(function (res, rej) {
      var done = false, to = setTimeout(function () { if (!done) { done = true; rej(new Error('IndexedDB timed out')); } }, 5000);
      function ok(v) { if (!done) { done = true; clearTimeout(to); res(v); } }
      function no(e) { if (!done) { done = true; clearTimeout(to); rej(e || new Error('IndexedDB blocked')); } }
      try {
        if (!window.indexedDB) return no(new Error('no IndexedDB'));
        var r = indexedDB.open(IDB_NAME, 1);
        r.onupgradeneeded = function () { if (!r.result.objectStoreNames.contains(IDB_STORE)) r.result.createObjectStore(IDB_STORE); };
        r.onsuccess = function () { r.result.onversionchange = function () { try { r.result.close(); } catch (e) {} idbP = null; }; ok(r.result); };
        r.onerror = function () { no(r.error); };
        r.onblocked = function () { no(new Error('IndexedDB blocked')); };
      } catch (e) { no(e); }
    });
    idbP.catch(function () { idbP = null; });
    return idbP;
  }
  function idbOp(mode, fn) {
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction(IDB_STORE, mode), st = tx.objectStore(IDB_STORE), out = fn(st);
        tx.oncomplete = function () { res(out && out.result); };
        tx.onerror = function () { rej(tx.error || (out && out.error)); };
        tx.onabort = function () { rej(tx.error || new Error('IndexedDB write aborted')); };
      });
    });
  }
  function idbGet(k) { return idbOp('readonly', function (st) { return st.get(k); }); }
  function idbSet(k, v) { return idbOp('readwrite', function (st) { return st.put(v, k); }); }
  function idbDel(k) { return idbOp('readwrite', function (st) { return st['delete'](k); }); }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
  var Store = {
    ok: true,
    unreadable: false,  // saved data exists but could not be read: never write over it
    backend: 'idb',     // 'idb', or 'ls' when IndexedDB is not usable
    noIdb: false,       // true when we fell back to localStorage because IndexedDB would not open
    mem: null,          // the saved record as text, as last read or written
    q: Promise.resolve(), pend: false,
    quota: 0, usage: 0,
    // Reads the record into memory (and moves an old localStorage copy over). Always resolves.
    init: function () {
      var self = this;
      self.unreadable = false;
      function fallback() {
        self.backend = 'ls'; self.noIdb = true;  // the app warns plainly: this is a small 5 MB space, not the usual storage
        try { self.mem = localStorage.getItem(KEY); } catch (e) { self.unreadable = true; self.mem = null; }
      }
      return idb().then(function () { return Promise.all([idbGet(KEY), idbGet(SNAP_KEY)]); }).then(function (r) {
        var cur = r[0], lsRaw = lsGet(KEY), lsSnap = lsGet(SNAP_KEY);
        self.backend = 'idb';
        if (typeof cur !== 'string' || cur === '') cur = null;
        var next = cur, steps = [];
        if (lsRaw != null && lsRaw !== '') {
          if (cur == null) next = lsRaw;
          else if (lsRaw !== cur) {  // a stray old copy next to the new one (an old tab kept writing): keep both
            try { var a = JSON.parse(cur), b = JSON.parse(lsRaw); if (C.validate(b).length === 0 && C.validate(a).length === 0) next = JSON.stringify(C.merge(a, b, '').state); } catch (e) { next = cur; }
          }
          if (next !== cur) steps.push(idbSet(KEY, next).then(function () { return idbGet(KEY); }).then(function (back) { if (back !== next) throw new Error('copy did not match'); }));
        }
        if (lsSnap) steps.push(idbGet(SNAP_KEY).then(function (have) { return have ? null : idbSet(SNAP_KEY, lsSnap); }));
        return Promise.all(steps).then(function () {
          // everything is safely in IndexedDB: only now let go of the old copies
          if (lsRaw != null && lsRaw !== '') lsDel(KEY);
          if (lsSnap) lsDel(SNAP_KEY);
          self.mem = next;
        });
      }).catch(function (e) {
        // Could not use IndexedDB, or the move failed: keep working from localStorage, which still holds the data
        fallback();
      }).then(function () { return self.estimate(); });
    },
    load: function () {
      this.unreadable = false;
      var raw = this.mem;
      if (this.backend === 'ls') { try { raw = localStorage.getItem(KEY); this.mem = raw; } catch (e) { this.unreadable = true; return null; } }
      if (raw == null || raw === '') return null;  // a real first launch
      try {
        var j = JSON.parse(raw);
        if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not a polaris record');
        return C.migrate(j);
      } catch (e) { this.unreadable = true; return null; }
    },
    raw: function () { return this.mem; },
    fail: function (e) {
      this.ok = false;
      toast('Could not save on this device. Export a backup now.');
      if (syncing) syncFail('This device is out of room');
      try { render(); } catch (x) {}
    },
    save: function (s) {
      if (this.unreadable) { this.ok = false; return false; }
      s.meta.updated = C.now();
      var self = this, str = JSON.stringify(s);
      if (this.backend === 'ls') {
        try { localStorage.setItem(KEY, str); this.mem = str; this.ok = true; } catch (e) { this.fail(e); }
        return this.ok;
      }
      this.mem = str; this.ok = true;
      if (!this.pend) {
        this.pend = true;
        this.q = this.q.then(function () { self.pend = false; return idbSet(KEY, self.mem); }).then(function () { self.ok = true; self.usage = 0; }, function (e) { self.fail(e); });
      }
      return true;
    },
    // resolves when every queued write has landed
    flush: function () { return this.q; },
    // erase the record and the safety copy (queued behind any write in flight)
    wipe: function () {
      var self = this; this.mem = null; this.pend = false;
      lsDel(KEY); lsDel(SNAP_KEY);
      if (this.backend === 'idb') this.q = this.q.then(function () { return idbDel(KEY); }).then(function () { return idbDel(SNAP_KEY); }).catch(function () {});
      return this.q;
    },
    // a safety copy of what was here before joining another device (best effort)
    snap: function (obj) {
      var str = JSON.stringify(obj);
      if (this.backend === 'ls') { try { localStorage.setItem(SNAP_KEY, str); } catch (e) {} return; }
      this.q = this.q.then(function () { return idbSet(SNAP_KEY, str); }).catch(function () {});
    },
    size: function () { return (this.mem || '').length * 2; },
    // how much room this browser gives polaris (not a fixed 5 MB any more)
    estimate: function () {
      var self = this;
      if (this.backend === 'ls') { this.quota = 5 * 1024 * 1024; return Promise.resolve(); }
      try {
        if (navigator.storage && navigator.storage.estimate) return navigator.storage.estimate().then(function (e) { self.quota = (e && e.quota) || 0; self.usage = (e && e.usage) || 0; }, function () {});
      } catch (e) {}
      return Promise.resolve();
    },
    token: function (v) {
      try { if (v === undefined) return localStorage.getItem(TOKEN_KEY) || ''; if (v) localStorage.setItem(TOKEN_KEY, v); else localStorage.removeItem(TOKEN_KEY); } catch (e) { return ''; }
    },
    persist: function () { try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {} }
  };
  // device-local, never part of the synced record
  var DEV_KEY = 'polaris.device', SYNC_KEY = 'polaris.syncstate', devMemo = '';
  function deviceId() {
    if (devMemo) return devMemo;
    try { devMemo = localStorage.getItem(DEV_KEY) || ''; if (!devMemo) { devMemo = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); localStorage.setItem(DEV_KEY, devMemo); } } catch (e) { devMemo = devMemo || 'tmp'; }
    return devMemo;
  }
  function syncState() { try { return JSON.parse(localStorage.getItem(SYNC_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function putSyncState(o) { try { localStorage.setItem(SYNC_KEY, JSON.stringify(o)); } catch (e) {} }
  function syncOk() { putSyncState({ okAt: C.now() }); }
  function syncUpdate() { var o = syncState(); o.upd = C.now(); putSyncState(o); }
  function needsUpdate() { var st = syncState(); return !!(st.upd && (!st.okAt || st.upd > st.okAt)); }
  var UPD_TEXT = 'This device is too old to open the synced copy yet. Update iOS (Settings, General, Software Update), or your browser, then open polaris again. Nothing is lost, and nothing here was changed.';
  function syncFail(msg) { var o = syncState(); o.errAt = C.now(); o.errMsg = msg; putSyncState(o); }
  // short plain message for any sync error
  function plainErr(e, who) {
    var m = String((e && e.message) || ''), st = e && e.status;
    if (!st && (e instanceof TypeError || /failed to fetch|networkerror|load failed|network request/i.test(m))) return 'Could not reach ' + (who || 'the sync server');
    if (/quota|out of room/i.test(m) || (e && e.name === 'QuotaExceededError')) return 'This device is out of room';
    if (who === 'GitHub') { if (st === 401) return 'GitHub did not accept the token'; if (st === 403) return 'The token cannot write to this repo'; if (st === 409) return 'Changed on another device mid-sync'; }
    m = m.split(/(?<=[.!?])\s/)[0].replace(/[.!?]+$/, '');
    return (m || 'Something went wrong').slice(0, 90);
  }
  function fmtAt(iso) {
    var d = new Date(iso), t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + t;
  }
  function syncStatus() {
    var st = syncState(), failed = st.errAt && (!st.okAt || st.errAt > st.okAt);
    if (needsUpdate() && (!failed || st.upd >= st.errAt)) return '<p class="small" id="sync-status"><span class="tag">Update needed</span> ' + esc(UPD_TEXT) + '</p>';
    if (failed) return '<p class="small" id="sync-status"><span class="tag warn">Not synced</span> Last try failed at ' + esc(fmtAt(st.errAt)) + ': ' + esc(st.errMsg || 'something went wrong') + '. It will try again on its own.</p>';
    if (st.okAt) return '<p class="small dim" id="sync-status">Last synced ' + esc(fmtAt(st.okAt)) + '</p>';
    return '';
  }
  var autoT = 0;
  function canAuto() { return S && !Store.unreadable && ((S.settings.dataMode === 'github' && S.settings.gh && S.settings.gh.owner && S.settings.gh.repo && Store.token && Store.token()) || (S.settings.dataMode === 'pair' && pairStore())); }
  function save() { S.meta.dirty = true; Store.save(S); if (canAuto() && !syncing) { clearTimeout(autoT); autoT = setTimeout(function () { sync(true); }, 2500); } }

  // ---------- helpers ----------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function safeUrl(u) { u = String(u || '').trim(); return /^https?:\/\//i.test(u) ? u : ''; }
  function linkOrText(u, label) { var s = safeUrl(u); return s ? '<a href="' + esc(s) + '" target="_blank" rel="noopener noreferrer">' + esc(label || s.replace(/^https?:\/\//, '').slice(0, 48)) + '</a>' : esc(u); }
  function topicById(id) { return S.topics.filter(function (t) { return t.id === id; })[0]; }
  function topicByName(n) { n = String(n || '').toLowerCase().trim(); return S.topics.filter(function (t) { return t.name.toLowerCase() === n || t.slug === C.slug(n); })[0]; }
  function live(list) { return (list || []).filter(function (x) { return !x.archived; }); }
  function counts() {
    return { topics: live(S.topics).length, inbox: S.inbox.filter(function (i) { return i.status === 'proposed'; }).length,
      waiting: S.waiting.filter(function (w) { return !w.done && !w.archived; }).length, vault: live(S.vault).length,
      log: live(S.log).length, decisions: S.topics.reduce(function (a, t) { return a + live(t.decisions).length; }, 0),
      conflicts: S.topics.reduce(function (a, t) { return a + t.conflicts.filter(function (c) { return !c.archived && (c.status || 'open') === 'open'; }).length; }, 0) };
  }
  function daysSince(iso) { if (!iso) return Infinity; return (Date.now() - new Date(iso).getTime()) / 864e5; }
  function fmtDay(iso) { if (!iso) return 'never'; var d = new Date(iso); return C.normDate(d.toISOString().slice(0, 10)); }
  function copy(text) {
    function fallback() { var t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select(); try { document.execCommand('copy'); toast('Copied'); } catch (e) { toast('Select and copy by hand'); } t.remove(); }
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(function () { toast('Copied'); }, fallback); else fallback();
  }
  function download(name, parts, type) {
    var blob = new Blob(parts, { type: type || 'application/octet-stream' }), a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }
  // a success receipt after a save: only when the save really landed (Store.save already said if it did not)
  function saved(msg, ms) { if (Store.ok) toast(msg, ms); }
  function toast(msg, ms) {
    var box = document.getElementById('toast'), d = document.createElement('div'); d.textContent = msg; box.appendChild(d);
    setTimeout(function () { d.remove(); }, ms || 2600);
  }
  function confirmBox(title, body, yes, cb, danger) {
    modal('<h2>' + esc(title) + '</h2><p class="dim">' + esc(body) + '</p><div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn ghost" data-act="close">Cancel</button><button class="btn ' + (danger ? 'danger' : 'primary') + '" data-act="confirm-yes">' + esc(yes) + '</button></div>');
    pending = cb;
  }
  var pending = null;
  function modal(html) { closeModal(); var s = document.createElement('div'); s.className = 'scrim'; s.id = 'scrim'; s.innerHTML = '<div class="modal" role="dialog" aria-modal="true">' + html + '</div>'; document.body.appendChild(s); var f = s.querySelector('input,textarea,select,button'); if (f) f.focus(); }
  function closeModal() { var s = document.getElementById('scrim'); if (s) s.remove(); }

  var ICON = {
    home: '<path d="M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    topics: '<circle cx="12" cy="12" r="3.5"/><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(-20 12 12)"/>',
    inbox: '<path d="M3 13h5l1.5 3h5L16 13h5M5 5h14l2 8v6H3v-6z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    waiting: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    vault: '<rect x="3" y="5" width="18" height="15" rx="2"/><circle cx="12" cy="12.5" r="3"/><path d="M12 9.5V8"/>',
    log: '<path d="M6 4h12v16H6zM9 8h6M9 12h6M9 16h4"/>',
    review: '<path d="M4 12l5 5L20 6"/>',
    guide: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17h.01"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    more: '<circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/>'
  };
  function ic(n) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICON[n] + '</svg>'; }
  var TRIDENT = '<svg class="tri" viewBox="0 0 20 24" aria-hidden="true"><path d="M10 23V6M3 3v5a7 7 0 0 0 14 0V3M10 2v4M3 3l-1.2 2M3 3l1.2 2M17 3l-1.2 2M17 3l1.2 2M10 2 8.8 4M10 2l1.2 2M7 19h6" fill="none" stroke="#c9a46c" stroke-width="2.3" stroke-linecap="round"/></svg>';
  function lockup() { if (window.POLARIS_ART.lockup) return '<a class="lockup img" href="#home"><img src="' + window.POLARIS_ART.lockup + '" alt="polaris by Gugui" width="640" height="203"></a>'; return '<a class="lockup" href="#home" aria-label="polaris by Gugui"><span class="word" aria-hidden="true"><span class="g">polar</span><span class="i"><span class="g">ı</span>' + TRIDENT + '</span><span class="g">s</span></span><span class="by" aria-hidden="true">by <b>Gugui</b></span></a>'; }

  // ---------- shell ----------
  var NAV = [['home', 'Home'], ['topics', 'Topics'], ['capture', 'Capture'], ['waiting', 'Waiting'], ['more', 'More']];
  var SIDE = [['home', 'Home'], ['topics', 'Topics'], ['capture', 'Capture', 'plus'], ['inbox', 'Inbox'], ['waiting', 'Waiting'], ['vault', 'Vault'], ['log', 'Log'], ['review', 'Weekly review'], ['guide', 'Guide'], ['settings', 'Settings']];
  function shell() {
    var c = counts(), on = function (n) { return route.name === n || (n === 'topics' && route.name === 'topic') || (n === 'more' && ['inbox', 'vault', 'log', 'review', 'guide', 'settings'].indexOf(route.name) >= 0); };
    var badge = { inbox: c.inbox, waiting: c.waiting };
    document.getElementById('nav').innerHTML = NAV.map(function (n) {
      if (n[0] === 'capture') return '<a class="cap" href="#capture" aria-label="Capture"><span class="ic">' + ic('plus') + '</span>Capture</a>';
      var b = n[0] === 'more' ? c.inbox : badge[n[0]];
      return '<a href="#' + n[0] + '" class="' + (on(n[0]) ? 'on' : '') + '">' + ic(n[0]) + n[1] + (b ? '<span class="badge">' + b + '</span>' : '') + '</a>';
    }).join('');
    document.getElementById('side').innerHTML = lockup() + SIDE.map(function (n) {
      var b = badge[n[0]];
      return '<a class="item ' + (on(n[0]) && n[0] !== 'more' ? 'on' : '') + '" href="#' + n[0] + '">' + ic(n[2] || n[0]) + n[1] + (b ? '<span class="badge">' + b + '</span>' : '') + '</a>';
    }).join('') + '<div class="foot">' + (!Store.ok ? 'Not saving on this device' : S.settings.dataMode === 'github' ? 'Syncs to GitHub' : (S.settings.dataMode === 'pair' && pairStore()) ? 'Syncs with your devices' : 'Saved on this device') + '<br>v' + VERSION + '</div>';
  }
  function top(title) { return '<div class="top">' + lockup() + (title ? '' : '') + '<a class="icon-btn" href="#settings" aria-label="Settings">' + ic('settings').replace('<svg', '<svg width="22" height="22"') + '</a></div>'; }

  // ---------- views ----------
  var V = {};
  V.home = function () {
    var c = counts(), since0 = S.settings.setupAt || '', stale = daysSince(S.reviews.length ? S.reviews[S.reviews.length - 1].at : since0) > (S.settings.reviewEvery || 7);
    var backupOld = daysSince(S.meta.lastBackup || since0) > 14 && S.settings.dataMode !== 'github';
    var st = [['topics', 'Topics', c.topics, 180], ['inbox', 'Inbox', c.inbox, 312], ['waiting', 'Waiting', c.waiting, 0], ['vault', 'Vault', c.vault, 52], ['log', 'Log', c.log, 128], ['guide', 'Guide', '', 228]];
    var pArt = S.settings.planetArt || window.POLARIS_ART.planet, rArt = S.settings.residentArt || window.POLARIS_ART.resident;
    var art = pArt ? ' art" style="--art:url(' + esc(pArt) + ')' : '';
    function moonOf(k) { var m = (window.POLARIS_ART || {}).moons; return m && m[k]; }
    var RX = 44, RY = 15, ROT = -16 * Math.PI / 180;
    function onRing(deg) { var a = deg * Math.PI / 180, x = RX * Math.cos(a), y = RY * Math.sin(a); return [50 + x * Math.cos(ROT) - y * Math.sin(ROT), 50 + x * Math.sin(ROT) + y * Math.cos(ROT)]; }
    var ringPath = function (r1, r2, front) { // half ellipse: front = lower half (in front of planet)
      var pts = [], i; for (i = 0; i <= 48; i++) { var a = (front ? 0 : 180) + i * 180 / 48, rad = a * Math.PI / 180, x = r1 * Math.cos(rad), y = r2 * Math.sin(rad); pts.push((50 + x * Math.cos(ROT) - y * Math.sin(ROT)).toFixed(2) + ',' + (50 + x * Math.sin(ROT) + y * Math.cos(ROT)).toFixed(2)); }
      return 'M' + pts.join(' L');
    };
    var ring = function (front) { return '<svg class="ring" viewBox="0 0 100 100" aria-hidden="true"><defs><linearGradient id="bzr' + (front ? 'f' : 'b') + '" x1="0" x2="1"><stop offset="0" stop-color="#6e5232"/><stop offset=".5" stop-color="#e2c08c"/><stop offset="1" stop-color="#6e5232"/></linearGradient></defs>' +
      '<path class="dashes' + (front ? ' f' : '') + '" d="' + ringPath(RX, RY, front) + '" fill="none" stroke="' + ((window.POLARIS_ART || {}).ring ? (front ? window.POLARIS_ART.ring[0] : window.POLARIS_ART.ring[1]) : 'rgba(185,168,255,' + (front ? '.75' : '.45') + ')') + '" stroke-width="' + (front ? '.42' : '.32') + '" stroke-linecap="round" stroke-dasharray="1.1 1.3"/>' +
      (pArt ? '' : '<path d="' + ringPath(35, 11.5, front) + '" fill="none" stroke="url(#bzr' + (front ? 'f' : 'b') + ')" stroke-width=".9" stroke-linecap="round" opacity="' + (front ? '.95' : '.55') + '"/>') + '</svg>'; };
    var A = window.POLARIS_ART, blink = !S.settings.residentArt && A.residentHalf && A.residentClosed;
    function resEl(cls) { if (!rArt) return ''; return '<div class="resident ' + cls + (blink ? ' blinks' : '') + '"' + (A.rar ? ' style="--rar:' + esc(A.rar) + '"' : '') + ' role="img" aria-label="polaris resident"><i style="--res:url(' + esc(rArt) + ')"></i>' + (blink ? '<i class="h" style="--res:url(' + esc(A.residentHalf) + ')"></i><i class="c" style="--res:url(' + esc(A.residentClosed) + ')"></i>' : '') + '</div>'; }
    var res = resEl('mob');
    var h = top() + '<div class="wrap"><div class="intro">' + res + '<h1>' + (S.profile.name ? 'Hi ' + esc(S.profile.name) + '.' : 'Your polaris') + '</h1><p class="dim small">One record per topic. Newest dated statement wins. Nothing gets lost between chats.</p></div><div id="home-alerts">' + alertsHtml() + '</div>' +
      '<section class="hero' + (A.looks ? ' looked' : '') + '" aria-label="Your polaris"' + (A.looks ? ' style="--pglow:' + esc(A.accent || '#8a74ff') + '"' : '') + '><div class="orb"><div class="back">' + ring(false) + '</div><div class="planet' + art + '"></div>' + (window.POLARIS_ART.heroSign && signHtml(window.POLARIS_ART) ? '<span class="hero-sign" aria-hidden="true" style="--pglow:' + esc(window.POLARIS_ART.accent || '#8a74ff') + '">' + signHtml(window.POLARIS_ART) + '</span>' : '') + '<div class="front">' + ring(true) + '</div>' +
      st.map(function (s) { var p = onRing(s[3]); return '<a class="station" href="#' + s[0] + '" style="left:' + p[0].toFixed(3) + '%;top:' + p[1].toFixed(3) + '%" aria-label="' + s[1] + (moonOf(s[0]) ? ', ' + moonOf(s[0]).name : '') + '">' + (moonOf(s[0]) ? '<i class="moon" style="--moon:url(' + moonOf(s[0]).img + ')"></i>' : ((window.POLARIS_ART || {}).dot ? '<i style="background:' + window.POLARIS_ART.dot[0] + ';box-shadow:' + window.POLARIS_ART.dot[1] + '"></i>' : '<i></i>')) + '<span class="lbl">' + s[1] + (moonOf(s[0]) ? '<em class="moonname">' + esc(moonOf(s[0]).name) + '</em>' : '') + (s[2] !== '' ? '<small>' + s[2] + '</small>' : '') + '</span></a>'; }).join('') +
      '</div>' + resEl('desk') + '</section>';
    if (!S.topics.length) h += '<div class="card"><h2>Start here</h2><p class="dim">Set up your homes and get the text that teaches your AI chats how to hand things back.</p><a class="btn primary" href="#setup">Set up polaris</a> <button class="btn" data-act="load-example">Load an example</button></div>';
    if (!(window.POLARIS_ART || {}).fresh && S.settings.setupDone && (S.settings.seenUpdate || 0) < 2 && (!S.settings.setupAt || S.settings.setupAt < '2026-11-25T18:30')) h += '<div class="card whatsnew"><h3 style="margin:0 0 4px">polaris got an update</h3><p class="small dim" style="margin:0 0 8px">Everything you saved is still here, untouched. Nothing to redo. New: <b>Save from Claude</b> (one tap, right below), <b>Switch devices</b> and optional <b>GitHub sync</b> in Settings to keep your phone and computer in step, and the harvest steps for each Project.</p><button class="btn sm" data-act="seen-update">Got it</button></div>';
    h += '<div class="card quick"><div><h3 style="margin:0">Save from Claude</h3><p class="small dim" style="margin:2px 0 0">Copy Claude\'s reply on any device, then tap here. polaris saves the box at the end of it.</p></div><button class="btn primary big" data-act="quick-save">Save from Claude</button></div>';
    var steps = []; live(S.topics).forEach(function (t) { live(t.progress || []).forEach(function (x) { if (x.status !== 'done') steps.push([t, x]); }); });
    if (steps.length) {
      var tp = steps[0][0], all = live(tp.progress), dn = all.filter(function (x) { return x.status === 'done'; }).length;
      h += '<div class="card nextup"><div class="row between"><h3 style="margin:0">Next up</h3><a class="small" href="#topic/' + esc(tp.id) + '">' + esc(tp.name) + ' · ' + dn + ' of ' + all.length + ' done</a></div><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="' + all.length + '" aria-valuenow="' + dn + '"><i style="width:' + Math.round(100 * dn / Math.max(1, all.length)) + '%"></i></div><ol class="steps-list">' +
        steps.filter(function (s) { return s[0] === tp; }).slice(0, 3).map(function (s) { return '<li>' + esc(s[1].text) + '</li>'; }).join('') + '</ol></div>';
    }
    if (S.settings.setupDone || S.topics.length) h += recapCard();
    if (S.settings.setupDone && !S.settings.harvestHidden) h += harvestCard(true);
    var nudges = [];
    if (c.inbox) nudges.push('<a href="#inbox">' + c.inbox + ' item' + (c.inbox > 1 ? 's' : '') + ' in your inbox</a> to sort');
    if (stale && S.topics.length) nudges.push('<a href="#review">Weekly review</a> is due');
    if (backupOld && S.topics.length) nudges.push('No backup in a while. <a href="#settings">Export one</a>');
    if (!Store.ok) nudges.push('This browser is not saving. <a href="#settings">Export now</a>');
    if (nudges.length) h += '<div class="card"><h3>Waiting on you</h3><ul class="list">' + nudges.map(function (n) { return '<li class="item"><span class="dot"></span><div class="body">' + n + '</div></li>'; }).join('') + '</ul></div>';
    h += '<div class="grid stats" style="margin-top:12px">' + [['topics', c.topics, 'topics'], ['inbox', c.inbox, 'to sort'], ['waiting', c.waiting, 'waiting on you'], ['topics', c.decisions, 'decisions'], ['topics', c.conflicts, 'open conflicts'], ['vault', c.vault, 'in the Vault']].map(function (x) { return '<a class="card stat" href="#' + x[0] + '"><b>' + x[1] + '</b><span>' + x[2] + '</span></a>'; }).join('') + '</div>';
    if (!S.settings.setupDone) h += '<div class="card" style="margin-top:12px"><div class="row between"><div><h3>The loop</h3><p class="dim small" style="margin:0">End any AI chat with the handoff prompt, paste the reply into Capture, sort it in the Inbox.</p></div><div class="row"><button class="btn" data-act="copy-handoff">Copy handoff prompt</button><a class="btn primary" href="#capture">Capture</a></div></div></div>';
    return h + '</div>';
  };

  V.topics = function () {
    var h = top() + '<div class="wrap"><div class="row between"><h1>Topics</h1><button class="btn primary" data-act="add-topic">New topic</button></div><p class="dim">Each topic is one record: where it stands, what was decided, what is open.</p>';
    var ts = live(S.topics);
    if (!ts.length) return h + '<div class="card empty">No topics yet. <a href="#setup">Run setup</a> or add one.</div></div>';
    h += '<div class="card"><ul class="list">' + ts.map(function (t) {
      var open = t.questions.filter(function (q) { return !q.archived && q.status !== 'answered'; }).length;
      return '<li class="item"><span class="dot ' + (t.status === 'harvested' ? 'harvested' : t.status === 'partly' ? 'partly' : '') + '"></span><div class="body"><a href="#topic/' + esc(t.id) + '"><b>' + esc(t.name) + '</b></a> ' + (t.locked ? '<span class="tag lock">locked</span>' : '') +
        '<div class="meta">' + esc(t.status) + ' · ' + live(t.start).length + ' start lines · ' + live(t.decisions).length + ' decisions · ' + open + ' open questions · updated ' + fmtDay(t.updated) + '</div></div></li>';
    }).join('') + '</ul></div><p class="faint small">Dots: empty = not started, half = partly (a record exists, sources not all read), full = harvested.</p></div>';
    return h;
  };

  var TABS = [['start', 'Start here'], ['decisions', 'Decisions'], ['ideas', 'Ideas'], ['questions', 'Questions'], ['conflicts', 'Conflicts'], ['sources', 'Sources']];
  V.topic = function () {
    var t = topicById(route.arg);
    if (!t) return top() + '<div class="wrap"><div class="card empty">That topic is gone. <a href="#topics">Back to topics</a></div></div>';
    if (!t.progress) t.progress = [];
    var TB = (live(t.progress).length ? [['progress', 'Progress']] : []).concat(TABS);
    if (ui.topicTab === 'start' && live(t.progress).length && !ui.tabPicked) ui.topicTab = 'progress';
    var tab = ui.topicTab, list = live(t[tab] || []).slice();
    if (tab === 'progress') list.sort(function (a, b) { return (a.status === 'done' ? 1 : 0) - (b.status === 'done' ? 1 : 0); });
    if (tab === 'start' || tab === 'decisions') list.sort(function (a, b) { return (a.superseded ? 1 : 0) - (b.superseded ? 1 : 0) || C.dateKey(b.said).localeCompare(C.dateKey(a.said)); });
    var h = top() + '<div class="wrap"><a href="#topics" class="small">← Topics</a><div class="row between" style="margin-top:6px"><h1>' + esc(t.name) + '</h1><div class="row">' +
      '<select data-act="topic-status" aria-label="Status">' + ['not started', 'partly', 'harvested'].map(function (s) { return '<option' + (t.status === s ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select>' +
      '<button class="btn sm" data-act="topic-md">Copy record</button><button class="btn sm ghost" data-act="topic-rename">Rename</button></div></div>' +
      '<div class="seg" role="tablist" style="margin:8px 0 12px">' + TB.map(function (x) { return '<button role="tab" data-act="tab" data-v="' + x[0] + '" class="' + (tab === x[0] ? 'on' : '') + '">' + x[1] + ' <span class="faint">' + live(t[x[0]]).length + '</span></button>'; }).join('') + '</div>';
    h += '<div class="card"><div class="row between"><h3 style="margin:0">' + TB.filter(function (x) { return x[0] === tab; })[0][1] + (tab === 'progress' ? ' <span class="faint small">' + live(t.progress).filter(function (x) { return x.status === 'done'; }).length + ' of ' + live(t.progress).length + ' done</span>' : '') + '</h3><button class="btn sm primary" data-act="add-line" data-v="' + tab + '">Add</button></div>';
    if (!list.length) h += '<div class="empty">Nothing here yet. Add a line or apply one from the Inbox.</div>';
    else h += '<ul class="list">' + list.map(function (x) { return lineHtml(t, tab, x); }).join('') + '</ul>';
    var assets = live(S.vault).filter(function (v) { return v.topic === t.id; });
    h += '</div>' + (assets.length ? '<div class="card"><h3>In the Vault</h3><ul class="list">' + assets.map(function (v) { return '<li class="item"><div class="body">' + linkOrText(v.base, v.title) + '<div class="meta">' + esc(v.file) + ' · ' + esc(v.status) + '</div></div></li>'; }).join('') + '</ul></div>' : '');
    return h + '</div>';
  };
  function lineHtml(t, tab, x) {
    var tags = '';
    if (x.superseded) tags += '<span class="tag warn">superseded</span> ';
    if (x.locked) tags += '<span class="tag lock">locked</span> ';
    if (x.who === 'assistant') tags += '<span class="tag">assistant call</span> ';
    if (tab === 'progress') tags += '<span class="tag ' + (x.status === 'done' ? 'ok' : 'warn') + '">' + (x.status === 'done' ? 'done' : 'next') + '</span> ';
    if (tab === 'questions') tags += '<span class="tag ' + (x.status === 'answered' ? 'ok' : '') + '">' + esc(x.status || 'open') + '</span> ';
    if (tab === 'conflicts') tags += '<span class="tag ' + ((x.status || 'open') === 'open' ? 'bad' : 'ok') + '">' + esc(x.status || 'open') + '</span> ';
    tags += editTag(x);
    var body = '<div class="' + (x.superseded ? 'sup' : '') + '">' + esc(x.text || x.title) + '</div>';
    if (x.words) body += '<div class="words">“' + esc(x.words) + '”</div>';
    if (tab === 'conflicts' && x.other) body += '<div class="small dim">vs. ' + esc(x.other) + '</div>';
    if (x.answer) body += '<div class="small">Answer: ' + esc(x.answer) + '</div>';
    body += editBlock(x);
    var meta = (tab === 'progress' && x.status === 'done' ? 'done ' + esc(x.doneOn || x.said || '?') : 'said ' + esc(x.said || '?')) + (x.chat ? ' · ' + esc(x.chat) : '') + (x.base || x.url ? ' · ' + linkOrText(x.base || x.url) : '');
    var acts = '';
    if (!x.locked) {
      if ((tab === 'start' || tab === 'decisions') && !x.superseded) acts += '<button class="btn sm ghost" data-act="supersede" data-v="' + esc(x.id) + '">Superseded</button>';
      if (tab === 'progress') acts += '<button class="btn sm ' + (x.status === 'done' ? 'ghost' : 'primary') + '" data-act="step-toggle" data-v="' + esc(x.id) + '">' + (x.status === 'done' ? 'Not done yet' : 'Mark done') + '</button>';
      if (tab === 'questions' && x.status !== 'answered') acts += '<button class="btn sm ghost" data-act="answer" data-v="' + esc(x.id) + '">Answer</button>';
      if (tab === 'conflicts' && (x.status || 'open') === 'open') acts += '<button class="btn sm ghost" data-act="settle" data-v="' + esc(x.id) + '">Settle</button>';
      acts += '<button class="btn sm ghost" data-act="edit-line" data-v="' + esc(x.id) + '">Edit</button>';
    }
    acts += '<button class="btn sm ghost" data-act="lock-line" data-v="' + esc(x.id) + '">' + (x.locked ? 'Unlock' : 'Lock') + '</button>';
    if (!x.locked) acts += '<button class="btn sm ghost" data-act="archive-line" data-v="' + esc(x.id) + '">Archive</button>';
    return '<li class="item"><div class="body">' + tags + body + '<div class="meta">' + meta + '</div><div class="actions" style="margin-top:6px">' + acts + '</div></div></li>';
  }

  V.capture = function () {
    var cap = ui.capture, h = top() + '<div class="wrap"><h1>Capture</h1><p class="dim">Paste a chat\'s handoff reply. Nothing is saved until you add it to the Inbox.</p>';
    h += '<div class="card quick"><div><b>Fastest way</b><p class="small dim" style="margin:2px 0 0">Copy Claude\'s whole reply, then tap.</p></div><button class="btn primary" data-act="quick-save">Save from Claude</button></div>';
    h += '<div class="card"><div class="row between"><b>1. In your AI chat</b><button class="btn sm" data-act="copy-handoff">Copy handoff prompt</button></div><p class="dim small" style="margin:6px 0 0">Paste the prompt at the end of a chat. The reply holds a block that starts with POLARIS.</p></div>';
    h += '<div class="card"><b>2. Paste the reply here</b><textarea id="cap-text" placeholder="Paste the whole reply, chatter and all. polaris finds the block." aria-label="Paste the chat reply">' + esc(cap ? cap.text : '') + '</textarea>' +
      '<div class="row" style="margin-top:8px"><input type="text" id="cap-chat" placeholder="Chat name or link (optional)" value="' + esc(cap ? cap.chat : '') + '" style="flex:1;min-width:180px"><button class="btn primary" data-act="parse">Read it</button></div></div>';
    if (cap && cap.result) {
      var r = cap.result;
      h += '<div class="card"><div class="row between"><b>3. Check what it found: ' + r.items.length + ' item' + (r.items.length === 1 ? '' : 's') + '</b>' + (r.items.length ? '<button class="btn primary" data-act="cap-add">Add to Inbox</button>' : '') + '</div>';
      if (r.errors.length) h += '<ul class="small" style="color:var(--warn)">' + r.errors.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>';
      var unknown = {};
      r.items.forEach(function (i) { if (i.topic && !topicByName(i.topic)) unknown[i.topic] = 1; });
      if (Object.keys(unknown).length) h += '<p class="small dim">New topic names: ' + Object.keys(unknown).map(esc).join(', ') + '. They are not created for you. Each item waits in your Inbox with a Make this topic button, or you can pick another topic there.</p>';
      h += '<ul class="list">' + r.items.map(function (i) { return '<li class="item"><div class="body"><span class="tag">' + esc(i.kind) + '</span> <b>' + esc(i.topic || 'no topic') + '</b><div>' + esc(i.proposal) + '</div>' + (i.words ? '<div class="words">“' + esc(i.words) + '”</div>' : '') + '<div class="meta">said ' + esc(i.said) + (i.base ? ' · ' + linkOrText(i.base) : '') + '</div></div></li>'; }).join('') + '</ul></div>';
    }
    h += '<div class="card"><b>Or add one item by hand</b> <button class="btn sm" data-act="inbox-manual" style="margin-left:8px">New item</button></div>';
    return h + '</div>';
  };

  var KIND_TO = { fact: 'start', decision: 'decisions', idea: 'ideas', question: 'questions', conflict: 'conflicts', source: 'sources', done: 'progress', next: 'progress' };
  V.inbox = function () {
    var f = ui.inboxFilter, items = S.inbox.filter(function (i) { return i.status === f; }).sort(function (a, b) { return (b.created || '').localeCompare(a.created || ''); });
    var n = function (s) { return S.inbox.filter(function (i) { return i.status === s; }).length; };
    var h = top() + '<div class="wrap"><div class="row between"><h1>Inbox</h1><a class="btn primary" href="#capture">Capture</a></div><p class="dim">Proposals from your chats. Apply one to file it in its topic. Rejected items are kept, never deleted.</p>' +
      '<div class="seg" style="margin-bottom:12px">' + ['proposed', 'held', 'applied', 'rejected'].map(function (s) { return '<button data-act="inbox-filter" data-v="' + s + '" class="' + (f === s ? 'on' : '') + '">' + s + ' <span class="faint">' + n(s) + '</span></button>'; }).join('') + '</div>';
    if (!items.length) return h + '<div class="card empty">Nothing ' + esc(f) + '.</div></div>';
    if ((f === 'proposed' || f === 'held') && items.length > 1) h += '<div class="row" style="justify-content:flex-end;margin:-4px 0 10px"><button class="btn sm" data-act="apply-all">Apply all ' + items.length + '</button></div>';
    var opts = live(S.topics).map(function (t) { return '<option value="' + esc(t.id) + '">' + esc(t.name) + '</option>'; }).join('');
    h += '<div class="card"><ul class="list">' + items.map(function (i) {
      var t = topicByName(i.topic);
      var sel = '<select data-act="inbox-topic" data-v="' + esc(i.id) + '" aria-label="Topic" style="width:auto;padding:4px 8px"><option value="">' + (i.topic && !t ? 'New: ' + esc(i.topic) : 'Pick a topic') + '</option>' + opts.replace('value="' + (t ? esc(t.id) : '#') + '"', 'value="' + (t ? esc(t.id) : '#') + '" selected') + '</select>';
      return '<li class="item"><div class="body"><div class="row"><span class="tag">' + esc(i.kind) + '</span>' + (f === 'proposed' || f === 'held' ? sel : '<b>' + esc(i.topic) + '</b>') + '</div><div style="margin-top:6px">' + esc(i.proposal) + '</div>' +
        (i.words ? '<div class="words">“' + esc(i.words) + '”</div>' : '') + '<div class="meta">said ' + esc(i.said) + (i.chat ? ' · ' + linkOrText(i.chat) : '') + (i.base ? ' · ' + linkOrText(i.base) : '') + '</div>' +
        (f === 'proposed' || f === 'held' ? '<div class="actions" style="margin-top:6px">' + (i.topic && !t ? '<button class="btn sm primary" data-act="make-topic" data-v="' + esc(i.id) + '">Make this topic</button>' : '') + '<button class="btn sm' + (i.topic && !t ? '' : ' primary') + '" data-act="apply" data-v="' + esc(i.id) + '">Apply</button>' + (f === 'proposed' ? '<button class="btn sm ghost" data-act="hold" data-v="' + esc(i.id) + '">Hold</button>' : '') + '<button class="btn sm ghost" data-act="reject" data-v="' + esc(i.id) + '">Reject</button></div>' : '') + '</div></li>';
    }).join('') + '</ul></div>';
    return h + '</div>';
  };

  V.waiting = function () {
    var open = S.waiting.filter(function (w) { return !w.done && !w.archived; }), done = S.waiting.filter(function (w) { return w.done && !w.archived; });
    var row = function (w) { var t = topicById(w.topic); return '<li class="item"><input type="checkbox" class="check" data-act="toggle-wait" data-v="' + esc(w.id) + '"' + (w.done ? ' checked' : '') + ' aria-label="Done" style="width:20px;height:20px;accent-color:var(--v2);margin-top:2px"><div class="body">' + editTag(w) + '<div class="' + (w.done ? 'sup' : '') + '">' + esc(w.text) + '</div>' + editBlock(w) + '<div class="meta">' + (t ? '<a href="#topic/' + esc(t.id) + '">' + esc(t.name) + '</a> · ' : '') + 'said ' + esc(w.said || '') + (w.base ? ' · ' + linkOrText(w.base) : '') + '</div></div><button class="icon-btn" data-act="archive-wait" data-v="' + esc(w.id) + '" aria-label="Archive">×</button></li>'; };
    var h = top() + '<div class="wrap"><div class="row between"><h1>Waiting on you</h1><button class="btn primary" data-act="add-wait">Add</button></div><p class="dim">Calls and tasks only you can do. Every card should point somewhere.</p>';
    h += '<div class="card">' + (open.length ? '<ul class="list">' + open.map(row).join('') + '</ul>' : '<div class="empty">All clear.</div>') + '</div>';
    if (done.length) h += '<details class="ch" style="margin-top:12px"><summary>Done (' + done.length + ')</summary><ul class="list">' + done.map(row).join('') + '</ul></details>';
    return h + '</div>';
  };

  V.vault = function () {
    var f = ui.vaultFilter, items = live(S.vault).filter(function (v) { return f === 'all' || v.status === f; });
    var h = top() + '<div class="wrap"><div class="row between"><h1>Vault</h1><button class="btn primary" data-act="add-asset">Add</button></div><p class="dim">Your files, renders and docs: what they are, where they live, when they came up. polaris keeps the pointer, not the file.</p>' +
      '<div class="seg" style="margin-bottom:12px">' + ['all', 'unreviewed', 'approved'].map(function (s) { return '<button data-act="vault-filter" data-v="' + s + '" class="' + (f === s ? 'on' : '') + '">' + s + '</button>'; }).join('') + '</div>';
    if (!items.length) return h + '<div class="card empty">Nothing here yet.</div></div>';
    h += '<div class="card"><ul class="list">' + items.map(function (v) { var t = topicById(v.topic); return '<li class="item"><div class="body"><b>' + linkOrText(v.base, v.title) + '</b> <span class="tag ' + (v.status === 'approved' ? 'ok' : 'warn') + '">' + esc(v.status) + '</span> ' + editTag(v) + editBlock(v) + '<div class="meta">' + esc(v.file || '') + (t ? ' · ' + esc(t.name) : '') + ' · said ' + esc(v.said || '') + '</div><div class="actions" style="margin-top:6px"><button class="btn sm ghost" data-act="asset-status" data-v="' + esc(v.id) + '">' + (v.status === 'approved' ? 'Mark unreviewed' : 'Approve') + '</button><button class="btn sm ghost" data-act="archive-asset" data-v="' + esc(v.id) + '">Archive</button></div></div></li>'; }).join('') + '</ul></div>';
    return h + '</div>';
  };

  V.log = function () {
    var f = ui.logFilter, items = live(S.log).filter(function (l) { return f === 'all' || l.type === f; }).sort(function (a, b) { return (b.created || '').localeCompare(a.created || ''); });
    var h = top() + '<div class="wrap"><div class="row between"><h1>Log</h1><button class="btn primary" data-act="add-log">Add</button></div><p class="dim">Two kinds of rows. Ledger: a complaint, correction or good idea, with the fix and its status, so nothing gets lost when a chat runs long. Call: a decision an AI made without asking you, what it chose, and what changed.</p>' +
      '<div class="seg" style="margin-bottom:12px">' + [['all', 'All'], ['ledger', 'Ledger'], ['call', 'Calls']].map(function (s) { return '<button data-act="log-filter" data-v="' + s[0] + '" class="' + (f === s[0] ? 'on' : '') + '">' + s[1] + '</button>'; }).join('') + '</div>';
    if (!items.length) return h + '<div class="card empty">Nothing logged yet.</div></div>';
    h += '<div class="card"><ul class="list">' + items.map(function (l) { return '<li class="item"><div class="body"><span class="tag">' + esc(l.type) + '</span> <span class="tag ' + (l.status === 'done' ? 'ok' : 'warn') + '">' + esc(l.status || 'open') + '</span> ' + editTag(l) + editBlock(l) + '<div style="margin-top:4px">' + esc(l.text) + '</div>' + (l.fix ? '<div class="small dim">Fix: ' + esc(l.fix) + '</div>' : '') + '<div class="meta">said ' + esc(l.said || '') + '</div><div class="actions" style="margin-top:6px"><button class="btn sm ghost" data-act="log-done" data-v="' + esc(l.id) + '">' + (l.status === 'done' ? 'Reopen' : 'Mark done') + '</button></div></div></li>'; }).join('') + '</ul></div>';
    return h + '</div>';
  };

  V.review = function () {
    var c = counts(), last = S.reviews.length ? S.reviews[S.reviews.length - 1] : null;
    var steps = [
      ['Sort the Inbox', c.inbox + ' proposed', '#inbox'],
      ['Clear what you can from Waiting', c.waiting + ' open', '#waiting'],
      ['Settle open conflicts (newest dated statement wins, or mark superseded)', c.conflicts + ' open', '#topics'],
      ['Move topics between not started, partly and harvested', live(S.topics).length + ' topics', '#topics'],
      ['Approve or flag new Vault entries', live(S.vault).filter(function (v) { return v.status !== 'approved'; }).length + ' unreviewed', '#vault'],
      ['Close done rows in the Log', live(S.log).filter(function (l) { return l.status !== 'done'; }).length + ' open', '#log'],
      ['Back up or sync', S.settings.dataMode === 'github' ? 'last sync ' + fmtDay(S.meta.lastSync) : 'last backup ' + fmtDay(S.meta.lastBackup), '#settings']
    ];
    var h = top() + '<div class="wrap"><h1>Weekly review</h1><p class="dim">Fifteen minutes, once a week. Last review: ' + (last ? fmtDay(last.at) : 'never') + '.</p><div class="card"><ul class="list">' +
      steps.map(function (s, i) { return '<li class="item"><label class="check" style="margin:0"><input type="checkbox" id="rv' + i + '"><span><b>' + esc(s[0]) + '</b><br><span class="small dim">' + esc(s[1]) + ' · <a href="' + s[2] + '">open</a></span></span></label></li>'; }).join('') +
      '</ul><label for="rv-note">Notes (optional)</label><textarea id="rv-note" placeholder="Anything worth remembering from this week"></textarea><div class="row" style="margin-top:10px"><button class="btn primary" data-act="review-done">Mark reviewed</button></div></div>';
    if (S.reviews.length) h += '<details class="ch" style="margin-top:12px"><summary>Past reviews (' + S.reviews.length + ')</summary><ul class="list">' + S.reviews.slice().reverse().map(function (r) { return '<li class="item"><div class="body"><b>' + fmtDay(r.at) + '</b>' + (r.note ? '<div class="small">' + esc(r.note) + '</div>' : '') + '</div></li>'; }).join('') + '</ul></details>';
    return h + '</div>';
  };

  V.more = function () {
    var c = counts();
    return top() + '<div class="wrap"><h1>More</h1><div class="grid">' + [['inbox', 'Inbox', c.inbox + ' to sort'], ['vault', 'Vault', c.vault + ' entries'], ['log', 'Log', c.log + ' rows'], ['review', 'Weekly review', ''], ['guide', 'Guide', 'How it works'], ['settings', 'Settings', 'Data, sync, backup']].map(function (x) { return '<a class="card stat" href="#' + x[0] + '"><div style="width:24px;height:24px;color:var(--v1)">' + ic(x[0]) + '</div><b style="font-size:18px;margin-top:6px">' + x[1] + '</b><span>' + x[2] + '</span></a>'; }).join('') + '</div></div>';
  };

  // ---------- front door + handoff text ----------
  function handoffPrompt() {
    var names = live(S.topics).map(function (t) { return t.name; });
    return 'polaris handoff. Look back over this whole chat and give me one POLARIS block with every decision, fact, idea, open question, thing waiting on me, file, source or correction worth keeping.\n\n' +
      'Use exactly this format in one code block. One item per group, groups split by a line with ---.\n\n' +
      '```\nPOLARIS v1\ntopic: ' + (names.length ? names[0] : '<topic name>') + '\n---\nkind: decision\nsaid: MM/DD/YYYY\nwords: my exact words, if I said it\nproposal: one plain sentence of what to record\nbase: a link or file name it came from\n---\nEND POLARIS\n```\n\n' +
      'kind is one of: fact, decision, idea, question, waiting, asset, source, correction, conflict, done (a step finished), next (a step still to do).\n' +
      (names.length ? 'My topics: ' + names.join(', ') + '. Put a topic: line in a group when it belongs to a different topic than the first line.\n' : '') +
      'Rules: only things actually said or decided in this chat. said is the date it was said here. Quote me word for word in words, never reword me. If you made a call without asking me, start the proposal with "assistant call:". Leave a field blank rather than guess. No commentary outside the block.';
  }
  function topicLine() { var n = live(S.topics).map(function (t) { return t.name; }); return n.length ? 'My topics: ' + n.join(', ') + '.' : 'I have not set my topics yet: suggest four to six from what you find, then use them.'; }
  var BLOCK = '```\nPOLARIS v1\ntopic: <topic name>\n---\nkind: fact | decision | idea | question | waiting | asset | source | correction | conflict | done | next\nsaid: MM/DD/YYYY\nwords: my exact words, if I said it\nproposal: one plain sentence of what to record\nbase: a link, file name or chat name it came from\n---\nEND POLARIS\n```';
  function harvestPrompt() {
    return 'polaris harvest. I want to catch my polaris up on everything I already told you in past chats.\n\n' + topicLine() + '\n\n' +
      'Work one topic per reply. For each topic: search my past chats with several different keywords (names, places, projects, words I would use), open the chats that matter, and read them, not just their titles. Then give me one POLARIS block for that topic in this exact format, groups split by a line with ---:\n\n' + BLOCK + '\n\n' +
      'If we are inside a Project, cover only the chats in this Project (I will run this once in each Project, and once outside Projects for the rest). Rules: only what was actually said or decided in those chats. said is the date of the chat it came from. Quote me word for word in words, never reword me. When two chats disagree, the newest one wins: record the newest as a fact and add a conflict item naming both. Things you suggested that I never agreed to are ideas, not decisions; start those with "assistant call:" if you made the call. Leave a field blank rather than guess. After the block, list the chats you could not open and the topic you will do next, then wait for me to say next.';
  }
  function catchupPrompt() {
    return 'polaris catch-up. Search my chats from the last 7 days (and any chat today), read the ones where something was decided, changed, learned or left waiting on me, and give me one POLARIS block covering all of it, newest first.\n\n' + topicLine() + '\n\n' + BLOCK + '\n\nSame rules as always: only what was said or decided, said is that chat\'s date, quote me exactly, newest wins, mark your own calls "assistant call:", leave blanks rather than guess.';
  }
  function frontDoor(kind) {
    var name = S.profile.name || 'me', rules = S.settings.rules.filter(function (r) { return r.on; });
    var homes = live(S.topics).map(function (t) { return '- ' + t.name + ' (' + t.status + ')'; }).join('\n') || '- (add your topics in polaris)';
    var body = '# polaris: start here\n\n' + (kind === 'chatgpt' ? '' : 'Read this before working with ' + name + '.\n\n') +
      name + ' keeps AI work in sync with polaris (polaris by Gugui): one record per topic, a Vault of files, an Inbox of proposals and a list of what is waiting on them. Chats propose; ' + name + ' decides.\n\n' +
      '## Topics\n' + homes + '\n\n## Rules\n' + rules.map(function (r, i) { return (i + 1) + '. ' + r.text; }).join('\n') + '\n\n' +
      '## Saving every chat\nIn every chat with ' + name + ': whenever something is decided, learned, changed or left waiting, end that reply with a POLARIS block so ' + name + ' can paste it into polaris. Do it without being asked, every time; never wait for a reminder. For anything being built, record each finished step as kind done and each step still to do as kind next. When ' + name + ' says "polaris handoff", give one block for the whole chat. "polaris harvest" means go through past chats topic by topic; "polaris catch-up" means the last 7 days.\n\n```\nPOLARIS v1\ntopic: <one of the topics above>\n---\nkind: fact | decision | idea | question | waiting | asset | source | correction | conflict | done | next\nsaid: MM/DD/YYYY\nwords: their exact words, if they said it\nproposal: one plain sentence\nbase: link or file name\n---\nEND POLARIS\n```\n\nQuote them word for word. Mark your own calls "assistant call:". Never guess a date or a fact: leave it blank.\n';
    if (kind === 'chatgpt') return body.slice(0, 1500);
    return body;
  }

  var SIGNS = {
    mercury: '<svg viewBox="0 0 24 34" aria-hidden="true"><path d="M6.5 2.5a5.5 5.5 0 0 0 11 0"/><circle cx="12" cy="13.5" r="6"/><path d="M12 19.5V32M7.5 26h9"/></svg>',
    jupiter: '<svg viewBox="0 0 26 34" aria-hidden="true"><path d="M3.5 9.5a5 5 0 0 1 9.5 1.8c0 5.2-5.6 9.6-9.5 13.2H23M18.5 3.5V32"/></svg>',
    neptune: '<svg viewBox="0 0 20 24" aria-hidden="true"><path d="M10 23V6M3 3v5a7 7 0 0 0 14 0V3M10 2v4M7 19h6"/></svg>',
    mars: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9.5" cy="14.5" r="6.5"/><path d="M14.1 9.9 21 3M15 3h6v6"/></svg>',
    aries: '<svg viewBox="0 0 26 26" aria-hidden="true"><path d="M13 24V11C13 5.5 9.5 2.5 6.3 2.5 3.6 2.5 2 4.6 2 7.1 2 9.6 3.8 11.3 5.8 11.3M13 11c0-5.5 3.5-8.5 6.7-8.5 2.7 0 4.3 2.1 4.3 4.6 0 2.5-1.8 4.2-3.8 4.2"/></svg>'
  };
  // ---------- looks (owner build only: python3 build.py --looks givre,mars). Device-local, never synced. ----------
  var LOOK_KEY = 'polaris.look', LOOK_FIELDS = ['planet', 'resident', 'residentHalf', 'residentClosed', 'accent', 'sign', 'ring', 'dot', 'signImg', 'rar'];
  function lookList() { return (window.POLARIS_ART || {}).looks || null; }
  function lookNow() { var L = lookList(); if (!L) return ''; var v = ''; try { v = localStorage.getItem(LOOK_KEY) || ''; } catch (e) {} return L[v] ? v : window.POLARIS_ART.look; }
  function applyLook(id) {
    var A = window.POLARIS_ART, L = lookList(), l = L && L[id]; if (!l) return;
    LOOK_FIELDS.forEach(function (k) { A[k] = l[k] || (k === 'ring' || k === 'dot' ? null : ''); }); A.look = id;
    var st = document.documentElement.style; Object.keys(L).forEach(function (k) { Object.keys(L[k].palette || {}).forEach(function (v) { st.removeProperty(v); }); });
    Object.keys(l.palette || {}).forEach(function (v) { st.setProperty(v, l.palette[v]); });
    // whole-app theme: CSS keys off html[data-look]; only the mars look has rules; any other id falls back to the violet defaults
    var de = document.documentElement; de.setAttribute('data-look', id);
    var tc = document.querySelector('meta[name=theme-color]'); if (tc) { var bg = getComputedStyle(de).getPropertyValue('--bg').trim(); if (bg) tc.setAttribute('content', bg); }
    window.__starRGB = getComputedStyle(de).getPropertyValue('--star').trim();
  }
  function signHtml(A) { return A.signImg ? '<img src="' + A.signImg + '" alt="">' : (SIGNS[A.sign] || ''); }
  function lookCard() {
    var L = lookList(), cur = lookNow(); if (!L) return '';
    return '<div class="card"><h2>Look</h2><p class="small dim">Which planet and character your Home shows. Saved on this device only.</p><div class="looks" role="group" aria-label="Look">' + Object.keys(L).map(function (k) {
      var l = L[k]; return '<button type="button" class="btn look-opt' + (k === cur ? ' on' : '') + '" data-act="look" data-v="' + k + '" aria-pressed="' + (k === cur) + '"><span class="look-thumb" aria-hidden="true"><i class="lt-p" style="--art:url(' + esc(l.planet) + ')"></i><i class="lt-r" style="--res:url(' + esc(l.resident) + ')"></i></span><span>' + esc(l.label) + '</span></button>';
    }).join('') + '</div></div>';
  }
  var PROJECTS_CHIP = '<span class="projects-chip" role="img" aria-label="Projects, in the Claude sidebar"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5h10M5.5 7.5h13"/><rect x="4" y="10.5" width="16" height="9.5" rx="2.5"/><path d="M4 13.5h16"/></svg>Projects</span>';
  function harvestCard(dismiss) {
    return '<div class="card harvest"><h3>Catch up your old chats <span class="faint small">optional</span></h3>' +
      '<p class="small dim">From now on Claude ends each chat with a save box, and you tap Save from Claude. The harvest goes back through the chats you already had, so polaris has those too. You do it once, at your own pace.</p>' +
      '<ol class="small steps-list"><li>Tap <b>Copy harvest prompt</b>.</li>' +
      '<li>In Claude, open <b>Projects</b> in the sidebar. It looks like this:<div class="chip-row">' + PROJECTS_CHIP + '</div></li>' +
      '<li>Open one Project, start a <b>new chat inside it</b>, paste and send. Claude can only see the chats in the Project you\'re in, so <b>do this once in each of your Projects</b>.</li>' +
      '<li>Chats that aren\'t in any Project: start one new chat outside Projects and paste it there too.</li>' +
      '<li>Claude goes topic by topic. Copy each reply, come back, tap <b>Save from Claude</b>. Type <b>next</b> in Claude for the next topic. Stop whenever you like; type next later to pick up.</li></ol>' +
      '<div class="row"><button class="btn" data-act="copy-harvest">Copy harvest prompt</button>' + (dismiss ? '<button class="btn ghost sm" data-act="harvest-hide">Hide this</button>' : '') + '</div></div>';
  }
  function syncCard(intro) {
    var on = S.settings.dataMode === 'pair' && pairStore(), P = S.settings.pair || {};
    var h = '<div class="card sync" id="sync">' + (intro || '<h2>Sync my devices</h2>');
    if (on) {
      h += '<p class="small"><span class="tag ok">On</span> Your phone and computer stay in step on their own. ' + '</p>' + (syncStatus() || (P.at ? '<p class="small dim">Last synced ' + esc(fmtAt(P.at)) + '</p>' : '')) +
        '<div class="row"><button class="btn primary" data-act="pair-now">Sync now</button><button class="btn" data-act="pair-show">' + (ui.pairShow ? 'Hide my code' : 'Show my code') + '</button><button class="btn ghost sm" data-act="pair-off">Turn off on this device</button></div>';
      if (ui.pairShow) h += '<div class="codebox"><p class="small dim">Your code. Send it to your other device, then on that device: Sync my devices, I have a code, paste, Join. <b>Save it in Notes or Passwords too</b>: it is also your recovery code for a new phone. Keep it private, like a password.</p><textarea readonly id="pair-code" aria-label="Your sync code">' + esc(pairStore()) + '</textarea><div class="row"><button class="btn primary" data-act="pair-share">Share code</button><button class="btn" data-act="pair-copy">Copy code</button>' + (recCheck() ? '' : '<button class="btn ghost" data-act="rec-open">I saved it, check it</button>') + '</div></div>';
      var checked = recCheck();
      if (ui.recCheck) h += '<div class="codebox" id="rec"><h3 style="margin:0 0 4px">Check my recovery code</h3><p class="small dim">Paste the code from where you saved it, like Notes or Passwords. polaris tells you if it matches this device. It does not show the code here.</p><textarea id="rec-in" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="polaris1-..." aria-label="Paste your saved recovery code"></textarea><div class="row"><button class="btn primary" data-act="rec-check">Check</button><button class="btn ghost" data-act="rec-cancel">Not now</button></div></div>';
      else if (checked) h += '<p class="small dim" id="rec-line"><span class="tag ok">Checked</span> Your saved recovery code matched on ' + fmtDay(checked) + '. <button class="linkish" data-act="rec-open">Check again</button></p>';
      else h += '<p class="small" id="rec-line"><span class="tag warn">Not checked</span> Make sure the code you saved really works. <button class="linkish" data-act="rec-open">Check my recovery code</button></p>';
    } else if (ui.pairJoin) {
      h += '<p class="small dim">Paste the code from your other device. Everything here stays and is merged in, nothing is replaced.</p><textarea id="pair-in" placeholder="polaris1-..." aria-label="Paste your sync code"></textarea><div class="row"><button class="btn primary" data-act="pair-join">Join</button><button class="btn ghost" data-act="pair-cancel">Cancel</button></div>';
    } else {
      h += (intro ? '' : '<p class="small dim">Keep your phone and computer in lockstep. No accounts. Everything is encrypted on your device before it leaves, so nobody else can read it.</p>') +
        '<ol class="small steps-list"><li><b>On one device</b> (start with the one that has the most in it): tap <b>Start</b>, then <b>Share code</b> to send the code to your other device.</li><li><b>On the other device</b>: open polaris from its icon, tap <b>I have a code</b>, paste, <b>Join</b>.</li></ol>' +
        '<div class="row"><button class="btn primary" data-act="pair-start">Start</button><button class="btn" data-act="pair-join-open">I have a code</button></div>' +
        (S.settings.dataMode === 'github' ? '<p class="small faint">You use GitHub sync now. Starting this one switches this device over; your GitHub copy stays as it is.</p>' : '');
    }
    return h + '</div>';
  }
  function jumpGeneral() { return (window.POLARIS_PRESET || {}).jumpstart === '*'; }
  function jumpTopic() { var j = (window.POLARIS_PRESET || {}).jumpstart || ''; return j === '*' ? '' : j; }
  function jumpRole() { return (window.POLARIS_PRESET || {}).role || ''; }
  function generalPrompt() {
    var role = jumpRole();
    return 'polaris jumpstart. You are setting up polaris for me, start to finish. Guide me the whole way: do every step you can yourself, and when a step is mine, tell me exactly what to click or tap, one step at a time, then wait for me. Use everything you have in this session (Cowork): search of my past chats, my Projects, memory, connected folders, scheduled tasks and any connectors. Ask me only for what only I can do. Tell me as you finish each part.\n\n' +
      (role ? '## 1. Find every project I am working on or brainstorming, and where it lives\n' +
      'I am a ' + role + '. Find every project I am producing or editing right now, and where I brainstormed each one: which Claude Projects and chats it lives in, and which folders on my computer hold its files (project and session files, footage, stems, cuts and exports). Search my chats from the last 60 days and every Project you can see with several keywords (the project names, client and artist names, "edit", "cut", "mix", "session", "treatment", "brief", "deadline", "delivery"), and look in my connected folders. For each project: where it stands, what is done, what is next, the deadline if there is one, and where its brainstorm lives (link the chat or Project, give the folder path). Then do the same for anything I am brainstorming or researching (ideas, pitches, research threads), with where each one lives. Show me one list, newest first, and ask me if anything is missing before you go on.\n\n' :
      '## 1. Find what I have been working on\n' +
      'Search my chats from the last 30 days (and this Project, if we are in one) with several keywords, read the ones that matter, and pick the 4 to 6 topics that matter most in my life and work right now. Tell me the list.\n\n') +
      '## 2. Save every chat from now on, by default\n' +
      'In every chat with me from now on, whenever something is decided, learned, changed, finished or left waiting on me, end that reply with a POLARIS block (format below) without being asked, every time. Save this rule to your memory. If we are in a Project, save it to the Project\'s memory too. In Cowork, also save the "polaris: start here" text at the bottom of this message to your standing instructions (ask me first). If none of that works, tell me in one line where to paste it.\n\n' +
      '## 3. Give me my POLARIS block\n' +
      'End this reply with one POLARIS block covering those topics: the main facts (kind: fact), decisions (kind: decision), what only I can do (kind: waiting), open questions (kind: question), and for anything I am building, steps done (kind: done) and steps left (kind: next). Put a topic: line in every group. Exact format, groups split by a line with ---:\n\n' +
      '```\nPOLARIS v1\ntopic: <topic name>\n---\ntopic: <topic name>\nkind: fact\nsaid: MM/DD/YYYY\nwords: my exact words, if I said it\nproposal: one plain sentence\nbase: a link, file or chat name\n---\nEND POLARIS\n```\n\n' +
      '## 4. Tell me how to save it\n' +
      'Right after the block, tell me in plain steps: copy this whole reply, open polaris on my phone, paste it in the box on the jumpstart screen and tap Save it (later on, tap Save from Claude on the Home screen instead). Wait until I say done.\n\n' +
      '## 5. Offer the harvest\n' +
      'Then explain in two lines what the harvest is (going back through all my older chats so polaris has them too, one topic at a time) and ask if I want it now. If yes: if you can search my chats across all my Projects, do it yourself, one topic per reply, and remind me each time to copy the reply and tap Save from Claude in polaris. If you can only see some of them, list my Projects for me and walk me through it: open Projects in the Claude sidebar, open one Project, start a new chat inside it, paste the harvest prompt (in polaris: Home, Copy harvest prompt) and send, then the next Project, and once more in a new chat outside Projects. Keep track of which Projects are done.\n\n' +
      '## 6. Keep it going\n' +
      'If you can create scheduled tasks, offer one (ask me first): once a week, catch up anything from my chats that week and give me one POLARIS block, and notify me so I can tap Save from Claude.\n\n' +
      'Rules: only what was actually said, done or decided. Dates as MM/DD/YYYY. Quote me word for word in words, never reword me. If you made a call without asking me, start the proposal with "assistant call:". Leave a field blank rather than guess. Never put passwords, keys or tokens in the record.\n\n' +
      '---\n' + frontDoor('claude');
  }
  function welcome() {
    var A = window.POLARIS_ART || {}, pArt = S.settings.planetArt || A.planet, rArt = S.settings.residentArt || A.resident, J = jumpTopic(), nm = S.profile.name;
    var blink = !S.settings.residentArt && A.residentHalf && A.residentClosed;
    var res = rArt ? '<div class="resident w-res' + (blink ? ' blinks' : '') + '"' + (A.rar ? ' style="--rar:' + esc(A.rar) + '"' : '') + ' role="img" aria-label="' + esc(nm ? nm + ', your polaris resident' : 'Your polaris resident') + '"><i style="--res:url(' + esc(rArt) + ')"></i>' + (blink ? '<i class="h" style="--res:url(' + esc(A.residentHalf) + ')"></i><i class="c" style="--res:url(' + esc(A.residentClosed) + ')"></i>' : '') + '</div>' : '';
    var sign = signHtml(A);
    return '<section class="welcome" aria-labelledby="w-h" style="--pglow:' + esc(A.accent || '#8a74ff') + '">' +
      '<div class="w-art">' + '<div class="w-planet' + (pArt ? '' : ' none') + '"' + (pArt ? ' style="--art:url(' + esc(pArt) + ')"' : '') + '>' + '' + '</div>' + (sign ? '<span class="w-sign">' + sign + '</span>' : '') + res + '</div>' +
      '<div class="w-copy">' + (A.lockup ? '<img class="w-lock" src="' + A.lockup + '" alt="polaris by Gugui" width="640" height="203">' : '') +
      '<h1 id="w-h">' + (nm ? 'Hi ' + esc(nm) + '.' : 'Welcome to polaris.') + '</h1>' +
      '<p class="w-lead">' + (jumpRole() && !J ? 'Every project you\'re producing and editing or anything you\'re brainstorming and researching, kept in one place: where it stands, what\'s next, and where you brainstormed it.' : J ? 'Everything you build with Claude, kept in one place. Starting with your ' + esc(J.toLowerCase()) + ': every step done, every step left, kept up to date as you go.' : 'Everything your AI chats decide, kept in one place. Nothing gets lost between chats, and no chat starts from zero.') + '</p>' +
      (nm ? '' : '<label for="su-name">What should your chats call you?</label><input type="text" id="su-name" placeholder="First name" autocomplete="given-name">') +
      '<p class="w-meta">About 5 minutes · Your data stays on your device</p>' +
      '<div class="w-cta"><button class="btn primary big" data-act="setup-next">Let\'s begin</button><a class="w-skip" href="#home" data-act="setup-later">Look around first</a></div></div></section>';
  }
  function jumpstartPrompt() {
    var J = jumpTopic() || 'Website build';
    return 'polaris jumpstart. Do these in order and tell me as you finish each one. Use everything you have in this session: my connected folders, search of my past chats, memory, scheduled tasks and any connectors. Do the work yourself instead of telling me how. Ask me only for what only I can do (signing in, approving a folder or a task).\n\n' +
      '## 1. First and most important: save my ' + J.toLowerCase() + '\n' +
      'I am in the middle of building my website. I need the whole build written down so nothing is ever lost.\n' +
      '- If we are inside a Claude Project: this Project is my website build. Search every chat in this Project (several keywords, newest first) and read them, plus every file and note in the Project knowledge. That is the whole build.\n' +
      '- If you can see my files (Cowork with a folder connected, or Claude Code): find my website project. If it is not connected yet, ask me to add the folder. If there is more than one, ask me which. Read it properly: README, package.json or config, the git history (git log), recent changes, and any notes, TODOs or plans in it.\n' +
      '- Also, if you can search my past chats: search them about the website with several keywords (website, site, build, page, design, domain, deploy, launch, and anything specific you find) and read them, not just their titles.\n' +
      'Then write the full build record:\n' +
      '  a. What the site is, who it is for, and the tools it uses (framework, hosting, domain, services).\n' +
      '  b. Every step already done, in order, each with its date if you can find it.\n' +
      '  c. Where it stands right now: what works, what is half done, anything broken.\n' +
      '  d. Every step left, in order, as clear tasks.\n' +
      '  e. Open questions, and anything only I can do (logins, payments, content, decisions).\n' +
      '  f. Links and files that matter.\n' +
      '- If you can write files: save this as BUILD-PROGRESS.md in the website project, and add this standing rule to the project\'s CLAUDE.md (create it if missing): "After every step you finish on this site, update BUILD-PROGRESS.md: move the step to Done with today\'s date, update Right now and Next steps. Then end your reply with a POLARIS block with the steps done and the steps next." Ask me before writing if you need to.\n' +
      '- If you cannot write files: give me the record as a document I can keep.\n' +
      '- If we are in a Project: save the full record to this Project\'s memory too, word for word where it matters, so every new chat in this Project starts knowing exactly where the build stands. From now on, after every step we finish in this Project, update that memory (move the step to done with the date, update what is next) without me asking.\n\n' +
      '## 1b. Keep it current without me (Cowork)\n' +
      'If you can create scheduled tasks, set one up (ask me first): every evening, review that day\'s chats and the website folder, update BUILD-PROGRESS.md, save that day\'s POLARIS block as a file in a polaris folder inside the project (polaris/YYYY-MM-DD.md), and if you can, copy it to my clipboard and notify me, so all I do is open polaris on my phone and tap Save from Claude. Skip days with no changes.\n\n' +
      '## 2. Keep it saved from now on\n' +
      'In every chat with me from now on, whenever a build step is finished, something is decided, or something is left waiting on me, end that reply with a POLARIS block (format below) without being asked. If you can save to memory, remember this rule. In Cowork or Claude Code, also save the "polaris: start here" text at the bottom of this message where your standing instructions live (for example ~/.claude/CLAUDE.md or my Cowork instructions) so every session follows it (ask me first). If neither works, tell me in one line where to paste it.\n\n' +
      '## 3. Give me my POLARIS block\n' +
      'End this reply with one POLARIS block for topic "' + J + '": one group per step done (kind: done), one per step left (kind: next), the main facts (kind: fact), open questions (kind: question), what only I can do (kind: waiting), and key files or links (kind: asset or source). Exact format, groups split by a line with ---:\n\n' +
      '```\nPOLARIS v1\ntopic: ' + J + '\n---\nkind: done\nsaid: MM/DD/YYYY\nwords: my exact words, if I said it\nproposal: one plain sentence\nbase: a link, file or chat name\n---\nEND POLARIS\n```\n\n' +
      '## 4. Then my other chats: the harvest (optional, only when I say next)\n' +
      'After the block, explain in two lines what the harvest is (going back through my older chats so polaris has them too) and ask if I want it. If I say next, go one topic at a time with the same block format, and tell me which topic comes after.\n\n' +
      'Rules: only what was actually said, done or decided. Dates as MM/DD/YYYY. Quote me word for word in words, never reword me. If you made a call without asking me, start the proposal with "assistant call:". Leave a field blank rather than guess. Never put passwords, keys or tokens in the record.\n\n' +
      '---\n' + frontDoor('claude');
  }
  V.setup = function () {
    var J = jumpTopic(), step = ui.setupStep || 0;
    if (step === 0) return welcome();
    var G = jumpGeneral();
    if (!J && !G) return LEGACY_SETUP(step);
    if (J) ensureTopic(J);
    var where = ui.jsWhere || 'project';
    var h = top() + '<div class="wrap" style="max-width:660px"><div class="steps">' + [0, 1, 2].map(function (i) { return '<i class="' + (i <= step ? 'on' : '') + '"></i>'; }).join('') + '</div>';
    if (step === 1) {
      if (G) {
        h += '<div class="card js"><h1>Your jumpstart</h1><p class="dim">' + (jumpRole() ? 'One prompt sets it all up. Claude finds every project you\'re producing or editing, and anything you\'re brainstorming or researching, and where you brainstormed each one, saves it here, and from then on saves every chat on its own.' : 'One prompt sets it all up. Claude finds what you\'ve been working on, saves it here, and from then on saves every chat on its own.') + '</p>' +
          '<ol class="js-steps"><li><b>Copy your prompt</b><button class="btn primary" data-act="copy-jump">Copy jumpstart prompt</button></li>' +
          '<li><b>Paste it into Cowork</b><p class="small dim">On your computer, open the Claude app and go to <b>Cowork</b>. Paste and send. Cowork guides you through the rest, step by step: it tells you exactly what to click and when. Say yes when it asks to save or to set something up.</p><p class="small faint">No Cowork? Paste it into a new Claude chat instead.</p></li>' +
          '<li><b>Copy Claude\'s whole reply and paste it here</b><textarea id="js-text" placeholder="Paste the whole reply. polaris finds the POLARIS block." aria-label="Claude\'s reply">' + esc(ui.jsText || '') + '</textarea><p class="small faint">Claude on your computer? Copy there, then paste here. With the same Apple ID, your iPhone pastes what your Mac copied.</p></li></ol>' +
          '<p class="homeline"><b>Use polaris on your phone.</b> Your computer is where Claude works. Copy a reply there, then tap Save from Claude here.</p><div class="row between" style="margin-top:6px"><a class="small" href="#home" data-act="setup-later">Skip for now</a><button class="btn primary" data-act="js-save">Save it</button></div></div>';
        return h + '</div>';
      }
      h += '<div class="card js"><h1>Your jumpstart</h1><p class="dim">One prompt does it all. It saves your whole ' + esc(J.toLowerCase()) + ' first, every step done and every step left, then sets Claude up to keep it current.</p>' +
        '<ol class="js-steps">' +
        '<li><b>Copy your prompt</b><button class="btn primary" data-act="copy-jump">Copy jumpstart prompt</button></li>' +
        '<li><b>Paste it into Claude on your MacBook</b><p class="small" style="margin:0">Where have you been building your site?</p><div class="seg" role="tablist" aria-label="Where you build">' + [['project', 'In a Claude Project'], ['cowork', 'In a folder on my Mac']].map(function (o) { return '<button role="tab" data-act="js-where" data-v="' + o[0] + '" class="' + (where === o[0] ? 'on' : '') + '">' + o[1] + '</button>'; }).join('') + '</div>' +
        (where === 'project' ? '<p class="small dim">Open the Claude app and go to the <b>Project</b> where you\'ve been building your site. Start a <b>new chat inside that Project</b>, paste, and send. That\'s all. Claude reads every chat and file in that Project, writes down your whole build, and saves it to the Project\'s memory so it\'s never lost. Say yes if it asks to save.</p>' : where === 'cowork' ? '<p class="small dim">Open the Claude app on your MacBook and go to <b>Cowork</b>. Add your website\'s folder (the + button, then Add folder). Paste and send. It reads your build, saves BUILD-PROGRESS.md in your project, and offers to set up an evening task that keeps it current without you. Say yes when it asks.</p>' : where === 'code' ? '<p class="small dim">Open the Claude app, go to <b>Code</b>, and open your website\'s folder. Paste, send, and say yes when it asks to save files. It writes BUILD-PROGRESS.md into your project and keeps it updated after every step.</p>' : '<p class="small dim">Open the Claude app and start a new chat. If your website chats live in a Project, start it inside that Project so Claude can search them. Paste and send.</p>') + '</li>' +
        '<li><b>Copy Claude\'s whole reply and paste it here</b><textarea id="js-text" placeholder="Paste the whole reply. polaris finds the POLARIS block." aria-label="Claude\'s reply">' + esc(ui.jsText || '') + '</textarea><p class="small faint">On your iPhone? Copy the reply on your Mac, then paste here. With the same Apple ID, your iPhone pastes what your Mac copied.</p></li></ol>' +
        '<p class="homeline"><b>Use polaris on your phone.</b> Your computer is where Claude works. Copy a reply there, then tap Save from Claude here.</p><div class="row between" style="margin-top:6px"><a class="small" href="#home" data-act="setup-later">Skip for now</a><button class="btn primary" data-act="js-save">Save my build</button></div></div>';
    } else {
      if (G) {
        var tps = live(S.topics), n = S.inbox.filter(function (i) { return i.chat === 'jumpstart' && i.status === 'applied'; }).length;
        h += '<div class="card js"><h1>Your polaris is set up.</h1><p class="dim">' + n + ' thing' + (n === 1 ? '' : 's') + ' saved across ' + tps.length + ' topic' + (tps.length === 1 ? '' : 's') + '.</p>' +
          (tps.length ? '<ul class="steps-list">' + tps.map(function (t) { return '<li><a href="#topic/' + esc(t.id) + '" data-act="setup-finish">' + esc(t.name) + '</a></li>'; }).join('') + '</ul>' : '') +
          '<h3>From now on, Claude writes the save box</h3><p class="small dim">You never have to ask. Whenever something is decided or finished, Claude ends its reply with a POLARIS box on its own. Copy that reply, open polaris, tap <b>Save from Claude</b>. That\'s it.</p>' +
          '<p class="small faint">Quick check: start a new Claude chat and decide something small. If the reply ends with a POLARIS box, you\'re set. If not, tap <button class="linkish" data-act="copy-front" data-v="claude">Copy start-here</button> and paste it in Claude, Settings, Profile, the personal preferences box.</p>' +
          '</div>' + syncCard('<h2>Your phone and computer, as one</h2><p class="small dim">polaris works the same on your iPhone and your computer. Link them once, right here, and everything you save on one shows up on the other on its own, wherever you open it. No accounts, and it\'s encrypted before it leaves your device.</p>') + harvestCard(false) + '<div class="card"><div class="row"><a class="btn primary" href="#home" data-act="setup-finish">Go home</a></div></div>';
        return h + '</div>';
      }
      var t = topicByName(J), all = t ? live(t.progress || []) : [], dn = all.filter(function (x) { return x.status === 'done'; }), nx = all.filter(function (x) { return x.status !== 'done'; });
      h += '<div class="card js"><h1>Your ' + esc(J.toLowerCase()) + ' is saved.</h1><p class="dim">' + dn.length + ' step' + (dn.length === 1 ? '' : 's') + ' done, ' + nx.length + ' left.</p>' +
        (nx.length ? '<h3>Next up</h3><ol class="steps-list">' + nx.slice(0, 3).map(function (x) { return '<li>' + esc(x.text) + '</li>'; }).join('') + '</ol>' : '') +
        '<h3>From now on, Claude writes the save box</h3><p class="small dim">You never have to ask. Whenever a step is finished or something is decided, Claude ends its reply with a POLARIS box on its own. Copy that reply, open polaris, tap <b>Save from Claude</b>. That\'s it.</p>' +
        '<p class="small faint">Quick check: start a new Claude chat and decide something small. If the reply ends with a POLARIS box, you\'re set. If not, tap <button class="linkish" data-act="copy-front" data-v="claude">Copy start-here</button> and paste it in Claude, Settings, Profile, the personal preferences box.</p>' +
        '</div>' + harvestCard(false) + '<div class="card" style="text-align:left">' +
        '<div class="row">' + (t ? '<a class="btn primary" href="#topic/' + esc(t.id) + '" data-act="setup-finish">See the whole build</a>' : '') + '<a class="btn" href="#home" data-act="setup-finish">Go home</a></div></div>';
    }
    return h + '</div>';
  };
  function LEGACY_SETUP(step) {
    var total = 5;
    var h = top() + '<div class="wrap" style="max-width:640px"><div class="steps">' + Array.from({ length: total }, function (_, i) { return '<i class="' + (i <= step ? 'on' : '') + '"></i>'; }).join('') + '</div><div class="card">';
    if (step === 1) {
      var tpl = ['Work', 'Personal life', 'Side projects', 'Creative work', 'Health and fitness', 'Money and admin', 'Learning', 'Home', 'Travel'];
      var have = S.topics.map(function (t) { return t.name; });
      h += '<h2>Your topics</h2><p class="dim">A topic is a home for one area of your life or work. Start with three to six. You can add more any time.</p><div class="tpl">' + tpl.map(function (n) { return '<label><input type="checkbox" name="tpl" value="' + esc(n) + '"' + (have.indexOf(n) >= 0 ? ' checked disabled' : '') + '>' + esc(n) + '</label>'; }).join('') + '</div><label for="su-custom">Your own (one per line)</label><textarea id="su-custom" placeholder="My band&#10;Kitchen remodel" style="min-height:80px"></textarea>';
    }
    if (step === 2) h += '<h2>Where your data lives</h2><p class="dim">You can change this later in Settings.</p>' +
      '<label class="check"><input type="radio" name="dm" value="device"' + (S.settings.dataMode !== 'github' ? ' checked' : '') + '><span><b>On this device</b><br><span class="small dim">No account, nothing leaves your phone or computer. Export a backup file now and then.</span></span></label>' +
      '<label class="check"><input type="radio" name="dm" value="github"' + (S.settings.dataMode === 'github' ? ' checked' : '') + '><span><b>Sync to my own GitHub repo</b><br><span class="small dim">Your record is saved as polaris.json in a private repo you own, so your phone and computer stay in step. Needs a GitHub account and a token. The Guide walks you through it.</span></span></label>';
    if (step === 3) h += '<h2>Your rules</h2><p class="dim">Your chats read these every time. Keep the ones you want.</p>' + S.settings.rules.map(function (r) { return '<label class="check"><input type="checkbox" data-rule="' + esc(r.id) + '"' + (r.on ? ' checked' : '') + '><span>' + esc(r.text) + '</span></label>'; }).join('');
    if (step === 4) h += '<h2>Teach your chats</h2><p class="dim">Paste this once where each AI reads standing instructions. That is the whole setup.</p>' +
      '<details class="ch" open><summary>Claude: Project instructions</summary><p class="small dim">In a Claude Project, open Project knowledge or instructions and paste it. For Claude Code, save it as CLAUDE.md in your project.</p><button class="btn sm" data-act="copy-front" data-v="claude">Copy for Claude</button></details>' +
      '<details class="ch"><summary>ChatGPT: custom instructions or a Project</summary><p class="small dim">Settings, Personalization, Custom instructions; or a ChatGPT Project\'s instructions. This copy is trimmed to fit.</p><button class="btn sm" data-act="copy-front" data-v="chatgpt">Copy for ChatGPT</button></details>' +
      '<details class="ch"><summary>Past chats: the harvest</summary><p class="small dim">Once, after setup: paste this in a chat that can search your history (a Claude Project, or ChatGPT with chat history on). It goes topic by topic. Paste each reply into Capture.</p><button class="btn sm" data-act="copy-harvest">Copy harvest prompt</button></details>' +
      '<details class="ch"><summary>Any other chat</summary><p class="small dim">No standing instructions? Paste the handoff prompt at the end of the chat instead.</p><button class="btn sm" data-act="copy-handoff">Copy handoff prompt</button></details>';
    h += '</div><div class="row between" style="margin-top:12px">' + (step ? '<button class="btn ghost" data-act="setup-back">Back</button>' : '<a class="btn ghost" href="#home">Later</a>') + '<button class="btn primary" data-act="setup-next">' + (step === total - 1 ? 'Done' : 'Next') + '</button></div></div>';
    return h;
  }

  V.guide = function () {
    var ch = [
      ['What polaris is', '<p>When you work with AI chats, the real decisions scatter: one chat knows the plan, another has the latest version, a third quietly contradicts both. polaris is the one place they all report back to.</p><ul><li><b>Topics</b>: one record per area, with a Start here block, decisions, ideas, open questions, conflicts and sources.</li><li><b>Inbox</b>: chats propose; you apply, hold or reject.</li><li><b>Waiting</b>: what only you can do.</li><li><b>Vault</b>: pointers to your files and where they live.</li><li><b>Log</b>: corrections you made and calls a chat made without asking.</li></ul>'],
      ['Your first day, step by step', '<p>Follow these in order the first time. After that, it is only the save loop.</p><ol>' +
        '<li><b>Install it.</b> iPhone: open the link in Safari, tap Share, then Add to Home Screen, then Add. Android: in Chrome, tap the menu, then Add to Home screen or Install app. From then on, open polaris from its icon, not the browser.</li>' +
        '<li><b>Run setup.</b> Tap <a href="#setup">Set up polaris</a>. Check your name, pick three to six topics, choose On this device, keep the rules, tap Done.</li>' +
        '<li><b>Teach Claude.</b> In <a href="#settings">Settings</a>, tap Copy start-here for Claude. In Claude, open Settings, then Profile, paste it into the personal preferences box and save. Using Claude Projects? Paste it into each Project\'s instructions too.</li>' +
        '<li><b>Test it.</b> Start a new Claude chat and decide something small. The reply should end with a box that starts with POLARIS v1.</li>' +
        '<li><b>Save that reply.</b> Copy the whole reply. Open <a href="#capture">Capture</a>, paste, tap Read it, then Add to Inbox.</li>' +
        '<li><b>Sort it.</b> Open <a href="#inbox">Inbox</a>. Apply what is right, Hold what you are unsure of, Reject what is wrong. Applied items land on their topic page.</li>' +
        '<li><b>Catch up on old chats.</b> Read the Harvest chapter below and do it once, in one sitting or a few.</li>' +
        '<li><b>Back up.</b> In Settings, tap Export backup (.json) and keep the file somewhere safe. Do it once a month.</li></ol>' +
        '<p><b>The save loop, every time:</b> copy the reply, Capture, Read it, Add to Inbox, Apply. No box at the end of a chat? Type <b>polaris handoff</b> in that chat.</p>' +
        '<p><b>Starting a new chat about a topic:</b> open the topic, tap Copy record, and paste it into the new chat first, so it starts knowing everything.</p>' +
        '<p class="dim">Read it found nothing? Make sure you copied the line that says POLARIS v1. The app looks old after an update? Close it fully and open it again.</p>'],
      ['Set it up (5 minutes)', '<ol><li>Open <a href="#setup">Setup</a>. Pick three to six topics.</li><li>Choose where your data lives: this device, or your own GitHub repo.</li><li>Keep the rules you want.</li><li>Copy the start-here text into your Claude Project instructions and your ChatGPT custom instructions (or a ChatGPT Project).</li></ol><p>That is it. Your chats now know your topics, your rules and how to hand things back.</p>'],
      ['The daily loop', '<ol><li>Work in any chat as usual.</li><li>At the end, say <b>polaris handoff</b>, or paste the <a href="#capture">handoff prompt</a>.</li><li>Copy the whole reply and paste it into <a href="#capture">Capture</a>. polaris finds the POLARIS block and shows what it read.</li><li>Add it to the Inbox. Then apply each item: a fact goes to Start here, a decision to Decisions, a waiting item to Waiting, a file to the Vault.</li></ol><p class="dim">Tip: when a new fact replaces an old one, mark the old line superseded. It stays in the record, crossed out, so you can always see what changed and when.</p>'],
      ['Harvest: catching up on past chats', '<p><b>Harvest</b> means going back through the chats you already had and pulling out what matters, so polaris starts full instead of empty. You do it once, after setup. After that, every new chat saves itself as you go.</p><ol><li>Copy the <b>harvest prompt</b> from <a href="#capture">Capture</a> or Settings.</li><li>In Claude, open <b>Projects</b> in the sidebar:<div class="chip-row">' + PROJECTS_CHIP + '</div>Open one Project, start a new chat inside it, paste and send. Claude can only see the chats in the Project you are in, so do this once in each of your Projects, plus once in a new chat outside Projects for the rest. (ChatGPT with chat history on works too.)</li><li>It works one topic at a time and replies with a POLARIS block. Paste each reply into Capture, add it to the Inbox, then say <b>next</b> in the chat.</li><li>Sort the Inbox: apply what is right, reject what is not, hold what you are unsure of. Conflicts land in the topic so you decide which version stands.</li></ol><p class="dim">Big history? Do your most important topic first, then the rest over a few sittings. Once a week, the <b>weekly catch-up</b> prompt does the same for the last 7 days, in case a chat ended without a handoff.</p>'],
      ['How polaris was made', '<p>polaris started as one person\'s fix for a real problem: dozens of AI chats and projects, each holding part of the story, and new chats repeating old plans or quietly overriding decisions. This is how he went about it. You can do the same, at any size.</p><ol><li><b>One pilot first.</b> He picked one topic and did the whole process on it before touching the rest.</li><li><b>Inventory.</b> He listed every chat and project he had, then grouped them into a handful of homes. Fewer, bigger homes beat many small ones.</li><li><b>Harvest in parallel.</b> Several AI helpers read the old chats at once, one topic each. Every fact kept the date it was said and the chat it came from.</li><li><b>He rules, the AI proposes.</b> Where chats disagreed, nothing was picked silently. Conflicts went on a list and he decided each one. By default the newest dated statement wins, and older lines stay in the record, marked superseded.</li><li><b>A Vault for files.</b> Images, documents and versions got a list saying what each is and where it lives.</li><li><b>A fresh check.</b> Before a topic counted as done, a fresh AI that had not seen the work read the record cold and answered questions from it.</li><li><b>One front door.</b> One start-here page every new chat reads first, so no chat starts from zero.</li><li><b>Keep it alive.</b> A running log of every correction he made, so nothing got lost when a chat ran long, and a weekly review.</li></ol><p class="dim">This app packs that whole method into one place, without the setup.</p>'],
      ['The weekly review', '<p>Once a week, open <a href="#review">Weekly review</a> and go down the list: sort the Inbox, clear Waiting, settle conflicts, move topic statuses, approve Vault entries, close Log rows, back up. polaris reminds you on Home when it is due.</p>'],
      ['The rules, and why', '<ul><li><b>Newest dated statement wins.</b> Chats repeat old plans. Dates settle it.</li><li><b>Nothing deleted without your yes.</b> polaris archives instead of deleting. Rejected Inbox items are kept.</li><li><b>Locked means locked.</b> Lock a line and it cannot be edited or archived until you unlock it.</li><li><b>Dates and sources on everything.</b> Every line says when it was said and where.</li><li><b>Pointers are links.</b> Put the link in base, and polaris makes it clickable.</li></ul>'],
      ['Keep your phone and computer in sync (GitHub)', '<p>Optional. Once it is on, every change you make on one device shows up on the other by itself: polaris syncs when you open it and a few seconds after every change. About 10 minutes, once. If you have Claude Cowork, paste this whole chapter into it and say <b>do this for me</b>: it can do every step except signing in and tapping Generate.</p><ol>' +
        '<li><b>Make a free GitHub account</b> at <a href="https://github.com/signup" target="_blank" rel="noopener">github.com/signup</a> (skip if you have one). Note your username.</li>' +
        '<li><b>Make a private home for your polaris.</b> Open <a href="https://github.com/new" target="_blank" rel="noopener">github.com/new</a>. Repository name: <code>my-polaris</code>. Choose <b>Private</b>. Tick <b>Add a README file</b>. Tap <b>Create repository</b>.</li>' +
        '<li><b>Make a key just for it.</b> Open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">github.com/settings/personal-access-tokens/new</a>. Token name: <code>polaris</code>. Expiration: <b>1 year</b>. Repository access: <b>Only select repositories</b>, then pick <code>my-polaris</code>. Under Permissions, Repository permissions, set <b>Contents</b> to <b>Read and write</b>. Leave everything else alone. Tap <b>Generate token</b> and copy it (it starts with <code>github_pat_</code>). GitHub shows it only once.</li>' +
        '<li><b>Connect this device.</b> In polaris, open <a href="#settings">Settings</a>, Your data, tap <b>GitHub sync</b>. Owner: your GitHub username. Repo: <code>my-polaris</code>. Leave Branch <code>main</code> and File <code>polaris.json</code>. Paste the token. Tap <b>Save and sync now</b>. You should see <b>Synced</b>.</li>' +
        '<li><b>Connect your other device.</b> Open your polaris link there, Settings, GitHub sync, same owner and repo, paste the same token, <b>Save and sync now</b>. Everything from the first device comes over and merges.</li></ol>' +
        '<p><b>From then on</b> you do nothing: open polaris on either device and it is up to date. If both devices changed the same line, the newer one wins and the other lands in your Inbox as held, so nothing is lost.</p>' +
        '<p class="dim">The key is stored only on your devices and is only ever sent to api.github.com. To stop, Settings has Forget token. When the key expires next year, make a new one (step 3) and paste it in.</p>'],
      ['Install it on your phone', '<p><b>iPhone or iPad</b>: open polaris in Safari, tap Share, then <b>Add to Home Screen</b>. It opens full screen and works offline. Installed apps keep their data more reliably than a browser tab, so install before you rely on it.</p><p><b>Android</b>: in Chrome, tap the menu, then <b>Install app</b>. Or install the polaris APK if you were given one.</p><p><b>Computer</b>: in Chrome or Edge, use the install icon in the address bar.</p>'],
      ['Backups and privacy', '<p>polaris has no server and no account. On this device, your record lives in browser storage. Export a backup from <a href="#settings">Settings</a> every week or two (the weekly review reminds you). The Markdown export gives you a folder of readable files, one per topic, that you can drop into any repo or notes app.</p><p class="dim">Do not paste passwords, card numbers or other people\'s private details into polaris or your chats.</p>']
    ];
    return top() + '<div class="wrap" style="max-width:720px"><h1>Guide</h1><p class="dim">Everything you need, in ten short parts.</p>' + ch.map(function (c, i) { return '<details class="ch"' + (i === 0 ? ' open' : '') + '><summary>' + (i + 1) + '. ' + c[0] + '</summary>' + c[1] + '</details>'; }).join('') + '<p class="faint small" style="margin-top:18px">polaris by Gugui · <a href="https://argorodrigo.com" target="_blank" rel="noopener">argorodrigo.com</a></p></div>';
  };

  function recapCard() {
    var last = S.reviews.length ? S.reviews[S.reviews.length - 1].at : '', since = last || S.settings.setupAt || (S.profile && S.profile.created) || '';
    var r = C.recap(S, since, deviceId()), h = '<div class="card recap"><div class="row between"><h3 style="margin:0">Since your last review</h3><span class="small dim">' + (last ? 'reviewed ' + esc(fmtAt(last)) : '') + '</span></div>';
    if (!r.total) return h + '<p class="small dim" style="margin:6px 0 0">Nothing new since ' + (last ? 'your last review' : 'setup') + '.</p></div>';
    var li = [];
    r.topics.forEach(function (t) { li.push('<li class="item"><div class="body"><a href="#topic/' + esc(t.id) + '"><b>' + esc(t.name) + '</b></a> <span class="tag">' + t.n + ' line' + (t.n > 1 ? 's' : '') + '</span>' + t.items.map(function (x) { return '<div class="small dim">' + esc(x) + '</div>'; }).join('') + (t.n > t.items.length ? '<div class="small faint">and ' + (t.n - t.items.length) + ' more</div>' : '') + '</div></li>'); });
    if (r.inbox.n) li.push('<li class="item"><div class="body"><a href="#inbox"><b>Inbox</b></a> <span class="tag">' + r.inbox.n + ' new</span>' + r.inbox.items.map(function (x) { return '<div class="small dim">' + esc(x) + '</div>'; }).join('') + '</div></li>');
    if (r.waitAdded || r.waitCleared) li.push('<li class="item"><div class="body"><a href="#waiting"><b>Waiting</b></a> ' + (r.waitAdded ? '<span class="tag">' + r.waitAdded + ' added</span> ' : '') + (r.waitCleared ? '<span class="tag ok">' + r.waitCleared + ' cleared</span>' : '') + '</div></li>');
    if (r.log) li.push('<li class="item"><div class="body"><a href="#log"><b>Log</b></a> <span class="tag">' + r.log + ' new row' + (r.log > 1 ? 's' : '') + '</span></div></li>');
    return h + '<ul class="list" style="margin-top:6px">' + li.join('') + '</ul>' + (r.other ? '<p class="small dim" style="margin:6px 0 0">' + r.other + ' of these came from your other device.</p>' : '') + '<div class="row" style="margin-top:10px"><button class="btn sm" data-act="recap-done">Mark reviewed</button></div></div>';
  }

  function fmtSize(b) { return b >= 1048576 ? (b / 1048576).toFixed(b >= 10485760 ? 0 : 1) + ' MB' : b >= 1073741824 ? '' : Math.round(b / 1024) + ' KB'; }
  function fmtRoom(b) { return b >= 1073741824 ? (b / 1073741824).toFixed(1).replace(/\.0$/, '') + ' GB' : fmtSize(b); }
  function quotaText(kb) {
    var used = fmtSize(Store.size());
    if (Store.backend === 'ls') return 'Using about ' + used + ' of roughly 5 MB browser storage.';
    return 'Using about ' + used + (Store.quota ? ' of the ' + fmtRoom(Store.quota) + ' this browser allows polaris.' : ' on this device.');
  }
  V.settings = function () {
    var gh = S.settings.gh, tok = Store.token(), kb = Math.round(Store.size() / 1024), pct = Store.quota ? Math.min(100, Math.max(kb ? 1 : 0, Math.round(Store.size() / Store.quota * 100))) : 0;
    var h = top() + '<div class="wrap" style="max-width:720px"><h1>Settings</h1>';
    h += '<div class="card"><h2>Your data</h2><div class="seg" style="margin:6px 0 10px"><button data-act="mode" data-v="device" class="' + (S.settings.dataMode !== 'github' ? 'on' : '') + '">On this device</button><button data-act="mode" data-v="github" class="' + (S.settings.dataMode === 'github' ? 'on' : '') + '">GitHub sync</button></div>' +
      '<div class="small dim" id="quota-line">' + quotaText(kb) + '</div><div class="meter" style="margin:6px 0 10px"><i style="width:' + pct + '%"></i></div>' +
      (S.settings.dataMode === 'github' ? syncStatus() : '') + '<div class="small dim">Last backup: ' + fmtDay(S.meta.lastBackup) + (S.settings.dataMode === 'github' ? ' · Last sync: ' + fmtDay(S.meta.lastSync) : '') + '</div></div>';
    h += lookCard();
    if (S.settings.dataMode === 'github') h += '<div class="card"><h2>GitHub sync</h2><p class="small dim">Use a private repo and a fine-grained token limited to that repo with Contents: Read and write. <a href="#guide">How</a></p>' +
      '<div class="row"><div style="flex:1;min-width:140px"><label for="gh-owner">Owner</label><input type="text" id="gh-owner" value="' + esc(gh.owner) + '" placeholder="your-github-name" autocapitalize="off"></div><div style="flex:1;min-width:140px"><label for="gh-repo">Repo</label><input type="text" id="gh-repo" value="' + esc(gh.repo) + '" placeholder="my-polaris" autocapitalize="off"></div></div>' +
      '<div class="row"><div style="flex:1;min-width:140px"><label for="gh-branch">Branch</label><input type="text" id="gh-branch" value="' + esc(gh.branch) + '"></div><div style="flex:1;min-width:140px"><label for="gh-path">File</label><input type="text" id="gh-path" value="' + esc(gh.path) + '"></div></div>' +
      '<label for="gh-token">Token ' + (tok ? '(saved on this device)' : '') + '</label><input type="password" id="gh-token" placeholder="' + (tok ? '••••••••  leave blank to keep' : 'github_pat_…') + '" autocomplete="off">' +
      '<div class="row" style="margin-top:12px"><button class="btn primary" data-act="gh-save-sync">Save and sync now</button>' + (tok ? '<button class="btn danger" data-act="gh-forget">Forget token</button>' : '') + '</div></div>';
    if (lookList()) h += (function () {  // the feed card is for the owner build only; friends' editions have no feed
      var fc = feedCfg(), ft = feedToken();
      return '<div class="card" id="feed-card"><h2>Feed from my repos</h2><p class="small dim">Pulls your polaris feed from a private repo you own, read only. Make a fine-grained token for that one repo with Contents set to Read-only. It stays on this device only: it is never synced and never goes into a backup or export. polaris checks on open and every 30 minutes while it is open, and never writes to GitHub with it.</p>' +
        '<div class="row"><div style="flex:1;min-width:180px"><label for="fd-repo">Owner / repo</label><input type="text" id="fd-repo" value="' + esc(fc.slug) + '" autocapitalize="off" spellcheck="false"></div><div style="flex:1;min-width:180px"><label for="fd-path">Path</label><input type="text" id="fd-path" value="' + esc(fc.path) + '" autocapitalize="off" spellcheck="false"></div></div>' +
        '<label for="fd-token">Read-only token ' + (ft ? '(saved on this device)' : '') + '</label><input type="password" id="fd-token" placeholder="' + (ft ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022  leave blank to keep' : 'github_pat_\u2026') + '" autocomplete="off">' +
        '<div class="row" style="margin-top:12px"><button class="btn primary" data-act="feed-save">Save and pull now</button><button class="btn" data-act="feed-pull">Pull now</button>' + (ft ? '<button class="btn danger" data-act="feed-forget">Forget token</button>' : '') + (fc.held ? '<button class="btn primary" data-act="feed-apply">Apply ' + fc.held.n + ' removals</button>' : '') + '</div>' +
        '<p class="small dim" id="feed-status" style="margin-top:10px">' + feedStatus() + '</p></div>';
    })();
    h += dropCard();
    h += syncCard();
    h += '<div class="card"><h2>Switch devices</h2><p class="small dim">Your phone is your polaris; your computer is where Claude works. To bring everything over to another device: tap <b>Copy my polaris</b> here, then on the other device tap <b>Paste from my other device</b>. On an iPhone and Mac with the same Apple ID, what you copy on one pastes on the other. Nothing is overwritten: both sides are merged. Want it to happen by itself? Turn on <a href="#guide">GitHub sync</a> (Guide, Keep your phone and computer in sync).</p><div class="row"><button class="btn primary" data-act="move-copy">Copy my polaris</button><button class="btn" data-act="move-paste">Paste from my other device</button></div></div>';
    h += '<div class="card"><h2>Backup and export</h2><div class="row"><button class="btn primary" data-act="export-json">Export backup (.json)</button><button class="btn" data-act="export-md">Export Markdown (.zip)</button><label class="btn" style="margin:0;color:var(--ink)">Import backup<input type="file" id="imp" accept=".json,application/json" hidden></label></div><p class="small dim">Import merges into what you have. Nothing here is overwritten without asking.</p></div>';
    h += '<div class="card"><h2>Teach your chats</h2><div class="row"><button class="btn" data-act="copy-front" data-v="claude">Copy start-here for Claude</button><button class="btn" data-act="copy-front" data-v="chatgpt">Copy for ChatGPT</button><button class="btn" data-act="copy-handoff">Copy handoff prompt</button><button class="btn" data-act="copy-harvest">Copy harvest prompt</button><button class="btn" data-act="copy-catchup">Copy weekly catch-up</button></div><details class="ch" style="margin-top:10px"><summary>Preview</summary><pre class="code">' + esc(frontDoor('claude')) + '</pre></details></div>';
    h += '<div class="card"><h2>You</h2><label for="st-name">Name your chats use</label><div class="row"><input type="text" id="st-name" value="' + esc(S.profile.name) + '" style="flex:1"><button class="btn" data-act="save-name">Save</button></div><label>Rules</label>' + S.settings.rules.map(function (r) { return '<label class="check"><input type="checkbox" data-act="rule" data-v="' + esc(r.id) + '"' + (r.on ? ' checked' : '') + '><span>' + esc(r.text) + '</span></label>'; }).join('') + '<div class="row"><a class="btn" href="#setup">Run setup again</a></div></div>';
    h += '<div class="card"><h2>Art</h2><p class="small dim">Swap the planet or add a resident with your own image (PNG or WebP, under 1 MB). Stored on this device.</p><div class="row"><label class="btn" style="margin:0;color:var(--ink)">Planet image<input type="file" id="art-planet" accept="image/*" hidden></label><label class="btn" style="margin:0;color:var(--ink)">Resident image<input type="file" id="art-res" accept="image/*" hidden></label>' + (S.settings.planetArt || S.settings.residentArt ? '<button class="btn ghost" data-act="art-clear">Use the default art</button>' : '') + '</div></div>';
    h += '<div class="card"><h2>Example and reset</h2><div class="row"><button class="btn" data-act="load-example">Load example topics</button><button class="btn danger" data-act="reset">Erase everything on this device</button></div></div>';
    h += '<div class="card"><h2>About</h2><p>' + lockup() + '</p><p class="small dim">Version ' + VERSION + '. Made by Gugui · <a href="https://argorodrigo.com" target="_blank" rel="noopener">argorodrigo.com</a>. No server, no tracking. Your record stays where you put it.</p></div>';
    return h + '</div>';
  };

  // ---------- forms ----------
  var FORM_FIELDS = {
    start: [['text', 'What is true now', 'area'], ['said', 'Said (MM/DD/YYYY)'], ['chat', 'Where (chat name)'], ['base', 'Link or file']],
    decisions: [['text', 'Decision', 'area'], ['words', 'Exact words (if any)', 'area'], ['who', 'Who decided', 'who'], ['said', 'Said (MM/DD/YYYY)'], ['base', 'Link or file']],
    ideas: [['text', 'Idea', 'area'], ['said', 'Said (MM/DD/YYYY)'], ['base', 'Link or file']],
    questions: [['text', 'Question', 'area'], ['said', 'Said (MM/DD/YYYY)'], ['base', 'Link or file']],
    conflicts: [['text', 'One version', 'area'], ['other', 'The other version', 'area'], ['said', 'Said (MM/DD/YYYY)'], ['base', 'Link or file']],
    sources: [['text', 'What it is'], ['base', 'Link'], ['said', 'Said (MM/DD/YYYY)']],
    waiting: [['text', 'What is waiting on you', 'area'], ['topic', 'Topic', 'topic'], ['base', 'Link'], ['said', 'Said (MM/DD/YYYY)']],
    vault: [['title', 'Title'], ['file', 'File name'], ['base', 'Where it lives (link)'], ['topic', 'Topic', 'topic'], ['said', 'Said (MM/DD/YYYY)']],
    log: [['text', 'What happened', 'area'], ['type', 'Kind', 'logtype'], ['fix', 'The fix', 'area'], ['said', 'Said (MM/DD/YYYY)']],
    inbox: [['proposal', 'Proposal', 'area'], ['kind', 'Kind', 'kind'], ['topic', 'Topic name'], ['words', 'Exact words', 'area'], ['chat', 'Chat'], ['base', 'Link or file'], ['said', 'Said (MM/DD/YYYY)']]
  };
  function form(title, kind, item, onSave) {
    item = item || {};
    var f = FORM_FIELDS[kind].map(function (fd) {
      var v = item[fd[0]] != null ? item[fd[0]] : (fd[0] === 'said' ? C.today() : ''), id = 'f-' + fd[0], t = fd[2];
      var input;
      if (t === 'area') input = '<textarea id="' + id + '" style="min-height:70px">' + esc(v) + '</textarea>';
      else if (t === 'topic') input = '<select id="' + id + '"><option value="">None</option>' + live(S.topics).map(function (x) { return '<option value="' + esc(x.id) + '"' + (x.id === v ? ' selected' : '') + '>' + esc(x.name) + '</option>'; }).join('') + '</select>';
      else if (t === 'who') input = '<select id="' + id + '"><option value="me">Me</option><option value="assistant"' + (v === 'assistant' ? ' selected' : '') + '>An AI, without asking (assistant call)</option></select>';
      else if (t === 'logtype') input = '<select id="' + id + '"><option value="ledger">Ledger: correction or idea</option><option value="call"' + (v === 'call' ? ' selected' : '') + '>Call: an AI decided without asking</option></select>';
      else if (t === 'kind') input = '<select id="' + id + '">' + C.KINDS.map(function (k) { return '<option' + (k === v ? ' selected' : '') + '>' + k + '</option>'; }).join('') + '</select>';
      else input = '<input type="text" id="' + id + '" value="' + esc(v) + '">';
      return '<label for="' + id + '">' + esc(fd[1]) + '</label>' + input;
    }).join('');
    modal('<h2>' + esc(title) + '</h2>' + f + '<div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn ghost" data-act="close">Cancel</button><button class="btn primary" data-act="form-save">Save</button></div>');
    pending = function () {
      var out = {};
      FORM_FIELDS[kind].forEach(function (fd) { var el = document.getElementById('f-' + fd[0]); out[fd[0]] = el ? el.value.trim() : ''; });
      if (out.said) out.said = C.normDate(out.said) || C.today();
      var main = out.text || out.title || out.proposal;
      if (!main) { toast('Add some text first'); return false; }
      onSave(out); return true;
    };
  }

  // ---------- actions ----------
  function findLine(t, id) { var hit = null; ['start', 'decisions', 'ideas', 'questions', 'conflicts', 'sources', 'progress'].forEach(function (c) { (t[c] || []).forEach(function (x) { if (x.id === id) hit = { list: c, x: x }; }); }); return hit; }
  function touch(o) { o.updated = C.now(); return o; }
  function newItem(o) { o.id = C.uid(); o.created = C.now(); o.updated = C.now(); o.dev = deviceId(); return o; }
  function ensureTopic(name) { var t = topicByName(name); if (t) return t; t = C.emptyTopic(name); S.topics.push(t); return t; }

  // One filing policy: a named topic that does not exist yet is never auto-created.
  // The item waits in the Inbox as held until the person taps Make this topic (opts.make) or picks another topic.
  function needsNewTopic(i) { return !!(i && i.topic && !topicByName(i.topic)); }
  function applyInbox(i, topicId, opts) {
    opts = opts || {};
    var t = topicId && topicId !== '#' ? topicById(topicId) : null;
    if (!t && i.topic) {
      t = topicByName(i.topic);
      if (!t) {
        if (!opts.make) { i.status = 'held'; touch(i); return 'held'; }
        t = ensureTopic(i.topic);
      }
    }
    var assistant = /^assistant call:/i.test(i.proposal), text = i.proposal.replace(/^assistant call:\s*/i, '');
    var base = { text: text, words: i.words, said: i.said, chat: i.chat, base: i.base };
    if (i.kind === 'waiting') S.waiting.push(newItem({ text: text, topic: t ? t.id : '', said: i.said, base: i.base }));
    else if (i.kind === 'asset') S.vault.push(newItem({ title: text, file: /\.[a-z0-9]{2,5}$/i.test(i.base) ? i.base : '', base: i.base, topic: t ? t.id : '', said: i.said, status: 'unreviewed' }));
    else if (i.kind === 'correction' && !t) S.log.push(newItem({ type: assistant ? 'call' : 'ledger', text: text, fix: '', said: i.said, status: 'open' }));
    else if (i.kind === 'correction') { // a correction updates the record and is logged
      S.log.push(newItem({ type: 'ledger', text: (i.words || text), fix: text, said: i.said, status: 'done' }));
      var co = newItem(base); t.start.push(co); touch(t); if (t.status === 'not started') t.status = 'partly';
      var old = t.start.filter(function (x) { return x !== co && !x.superseded && !x.archived && !x.locked; });
      i.status = 'applied'; touch(i); save();
      if (old.length && (!ui.bulk || ui.ask)) { askSupersede(t, co, old); return 'asked'; }
      return true;
    }
    else {
      if (!t) { toast('Pick a topic first'); return false; }
      var list = KIND_TO[i.kind] || 'start', o = newItem(base);
      if (list === 'progress') { applyStep(t, i, o); i.status = 'applied'; touch(i); return true; }
      if (list === 'decisions') o.who = assistant ? 'assistant' : 'me';
      if (list === 'conflicts') { o.status = 'open'; }
      t[list].push(o); touch(t);
      if (t.status === 'not started') t.status = 'partly';
      if (assistant && list === 'decisions') S.log.push(newItem({ type: 'call', text: text, fix: '', said: i.said, status: 'open' }));
      if (list === 'start') {
        var older = t.start.filter(function (x) { return x !== o && !x.superseded && !x.archived && !x.locked; });
        if (older.length && (!ui.bulk || ui.ask)) { i.status = 'applied'; touch(i); save(); askSupersede(t, o, older); return 'asked'; }
      }
    }
    i.status = 'applied'; touch(i); return true;
  }
  // a done step ticks off the matching next step instead of adding a second line
  function stepKey(x) { return String(x || '').toLowerCase().replace(/^(done|next|finished|completed)\s*[:\-]\s*/, '').replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim(); }
  function applyStep(t, i, o) {
    var k = stepKey(o.text), open = (t.progress || []).filter(function (x) { return !x.archived && x.status !== 'done' && stepKey(x.text) === k; })[0];
    if (i.kind === 'done' && open) { open.status = 'done'; open.doneOn = i.said || C.today(); touch(open); }
    else if (!(t.progress || []).some(function (x) { return !x.archived && stepKey(x.text) === k && x.status === (i.kind === 'done' ? 'done' : 'next'); })) {
      o.status = i.kind === 'done' ? 'done' : 'next'; if (o.status === 'done') o.doneOn = i.said || C.today(); t.progress.push(o);
    }
    touch(t); if (t.status === 'not started') t.status = 'partly';
  }
  // opts.ask: queue the "Does this replace anything?" prompt for each filed line (one at a time).
  // opts.make: create topics that do not exist yet (setup jumpstart only).
  // returns the number filed; ui.heldNew lists the held count and topic names after the call.
  function applyAll(list, opts) {
    opts = opts || {}; ui.bulk = true; ui.ask = !!opts.ask; var n = 0, heldNames = [], heldN = 0;
    list.forEach(function (i) {
      if (i.status !== 'proposed' && i.status !== 'held') return;
      var r = applyInbox(i, '', { make: opts.make });
      if (r === true || r === 'asked') n++;
      else if (r === 'held') { heldN++; if (heldNames.indexOf(i.topic) < 0) heldNames.push(i.topic); }
    });
    ui.bulk = false; ui.ask = false; ui.heldNew = { n: heldN, names: heldNames }; save(); return n;
  }
  var supQ = [];
  function nextSup() { if (supQ.length && !document.getElementById('scrim')) { var q = supQ.shift(); showSup(q.t, q.o, q.older); } }
  function askSupersede(t, o, older) { supQ.push({ t: t, o: o, older: older }); nextSup(); }
  function showSup(t, o, older) {
    modal('<h2>Does this replace anything?</h2><p class="dim">New line: ' + esc(o.text) + '</p><p class="small dim">Tick any older Start here line it replaces. They stay in the record, crossed out. Newest dated statement wins.</p>' + older.map(function (x) { return '<label class="check"><input type="checkbox" value="' + esc(x.id) + '" class="sup-pick"><span>' + esc(x.text) + ' <span class="faint">· ' + esc(x.said) + '</span></span></label>'; }).join('') + '<div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn ghost" data-act="close">Nothing</button><button class="btn primary" data-act="form-save">Mark superseded</button></div>');
    pending = function () { [].forEach.call(document.querySelectorAll('.sup-pick:checked'), function (c) { var h = findLine(t, c.value); if (h) { h.x.superseded = true; h.x.supersededBy = o.id; touch(h.x); } }); touch(t); return true; };
  }

  function exampleData() {
    var d = C.today();
    var g = C.emptyTopic('Garden'); g.status = 'partly';
    g.start.push(newItem({ text: 'Two raised beds on the south side, cedar, 4 by 8 feet.', said: d, chat: 'Garden planning chat' }));
    g.start.push(newItem({ text: 'One raised bed by the fence.', said: '10/02/2026', chat: 'First garden chat', superseded: true }));
    g.decisions.push(newItem({ text: 'Tomatoes and basil go in bed one.', words: 'tomatoes and basil, bed one, done', who: 'me', said: d }));
    g.decisions.push(newItem({ text: 'Drip line over soaker hose.', who: 'assistant', said: d }));
    g.questions.push(newItem({ text: 'Do the beds need a liner against gophers?', said: d, status: 'open' }));
    g.ideas.push(newItem({ text: 'A small herb spiral by the back door.', said: d }));
    var tr = C.emptyTopic('Trip to Lisbon');
    tr.start.push(newItem({ text: 'Five nights in April, staying in Alfama.', said: d }));
    tr.conflicts.push(newItem({ text: 'Day trip to Sintra on day 2.', other: 'Day trip to Sintra on day 4.', said: d, status: 'open' }));
    var w = C.emptyTopic('Work');
    w.start.push(newItem({ text: 'Weekly team sync moved to Tuesdays.', said: d }));
    S.topics.push(g, tr, w);
    S.waiting.push(newItem({ text: 'Order cedar boards for the beds.', topic: g.id, said: d, base: 'https://example.com/lumber' }));
    S.vault.push(newItem({ title: 'Garden layout sketch', file: 'garden-layout.png', base: 'https://example.com/garden-layout', topic: g.id, said: d, status: 'unreviewed' }));
    S.log.push(newItem({ type: 'ledger', text: 'The chat kept planning three beds after I said two.', fix: 'Start here now says two beds; the old line is marked superseded.', said: d, status: 'done' }));
    S.inbox.push(newItem({ topic: 'Garden', kind: 'idea', said: d, chat: 'Garden planning chat', words: '', proposal: 'Plant marigolds along the edges to keep pests off.', base: '', status: 'proposed' }));
    S.inbox.push(newItem({ topic: 'Trip to Lisbon', kind: 'decision', said: d, chat: 'Trip chat', words: 'lets do the tram at sunrise', proposal: 'Ride the 28 tram at sunrise on day 1.', base: '', status: 'proposed' }));
  }

  // ---------- GitHub sync ----------
  // ---------- device sync (encrypted pairing) ----------
  // One 32-byte secret, shown as a code. HKDF derives the vault id, the AES-GCM key and the access token.
  // The server only stores ciphertext and the token's hash.
  var PAIR_KEY = 'polaris.pair', enc = new TextEncoder(), dec = new TextDecoder();
  function b64u(buf) { var s = '', a = new Uint8Array(buf); for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function unb64u(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; var b = atob(s), a = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
  function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }
  function pairStore(v) {
    try {
      if (v === undefined) return localStorage.getItem(PAIR_KEY) || '';
      if ((localStorage.getItem(PAIR_KEY) || '') !== (v || '')) recCheck(null);  // a different code has not been checked yet
      if (v) localStorage.setItem(PAIR_KEY, v); else localStorage.removeItem(PAIR_KEY);
    } catch (e) { return ''; }
  }
  // "Check my recovery code": device-local only. Holds a date, never the code.
  var REC_KEY = 'polaris.recoveryCheckedAt';
  function recCheck(v) { try { if (v === undefined) return localStorage.getItem(REC_KEY) || ''; if (v) localStorage.setItem(REC_KEY, v); else localStorage.removeItem(REC_KEY); return true; } catch (e) { return v === undefined ? '' : false; } }
  function codeOf(s) { var m = String(s || '').replace(/\s+/g, '').match(/polaris1-[A-Za-z0-9_-]{43}-[a-f0-9]{4}/); return m ? m[0] : ''; }
  function sameCode(a, b) { if (!a || !b || a.length !== b.length) return false; var d = 0; for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
  function checkRecovery() {
    var el = document.getElementById('rec-in'), typed = el ? el.value : '';
    if (el) el.value = '';  // the pasted code does not stay on screen
    var got = codeOf(typed), mine = pairStore();
    typed = '';
    if (!mine) return toast('Sync is not on here, so there is no code to check.');
    if (!got) return toast('That does not look like a polaris code. Paste the whole code, starting with polaris1-', 5000);
    if (!sameCode(got, mine)) { got = ''; return toast('That code does not match this device. Check the copy you saved, then try again.', 5000); }
    got = '';
    var ok = recCheck(C.now()); ui.recCheck = false; render();
    toast(ok ? 'It matches. Your saved code will bring polaris back on a new device.' : 'It matches, but this device could not note that.', 5000);
  }
  function cryptoOk() { return !!(window.crypto && crypto.subtle && window.isSecureContext); }
  function makeCode(secret) {
    return crypto.subtle.digest('SHA-256', secret).then(function (h) { return 'polaris1-' + b64u(secret) + '-' + hex(h).slice(0, 4); });
  }
  function readCode(code) {
    var m = String(code || '').replace(/\s+/g, '').match(/polaris1-([A-Za-z0-9_-]{43})-([a-f0-9]{4})/);
    if (!m) return Promise.reject(new Error('That does not look like a polaris code. Copy the whole code, starting with polaris1-'));
    var secret = unb64u(m[1]);
    return crypto.subtle.digest('SHA-256', secret).then(function (h) { if (hex(h).slice(0, 4) !== m[2]) throw new Error('That code is cut off or mistyped. Copy it again, all of it.'); return secret; });
  }
  function derive(secret) {
    return crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits', 'deriveKey']).then(function (base) {
      var p = function (info) { return { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('polaris-sync-v1'), info: enc.encode(info) }; };
      return Promise.all([
        crypto.subtle.deriveBits(p('id'), base, 128),
        crypto.subtle.deriveBits(p('token'), base, 256),
        crypto.subtle.deriveKey(p('key'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      ]).then(function (r) { return { id: hex(r[0]), token: b64u(r[1]), key: r[2] }; });
    });
  }
  // Sealed payloads: AES-GCM over either plain JSON (older copies, first byte "{") or MAGIC + gzip(JSON) (bigger records).
  var MAGIC = [80, 90, 49, 58], GZIP_OVER = 1536 * 1024;  // "PZ1:"
  function gzipOk() { return typeof CompressionStream === 'function' && typeof DecompressionStream === 'function'; }
  function pipe(bytes, stream) {
    var w = stream.writable.getWriter();
    w.write(bytes).catch(function () {}); w.close().catch(function () {});
    return new Response(stream.readable).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }
  function pack(obj) {
    var raw = enc.encode(JSON.stringify(obj));
    // gzip only a record too big to travel plain: devices on an older polaris cannot read a gzip-marked copy (they fail with "Unexpected token 'P'"), so a normal-size record stays plain JSON
    if (!gzipOk() || raw.length < GZIP_OVER) return Promise.resolve(raw);
    return pipe(raw, new CompressionStream('gzip')).then(function (gz) { var out = new Uint8Array(MAGIC.length + gz.length); out.set(MAGIC, 0); out.set(gz, MAGIC.length); return out; }, function () { return raw; });
  }
  function unpack(pt) {
    var b = new Uint8Array(pt), zipped = MAGIC.every(function (m, i) { return b[i] === m; });
    if (!zipped) return Promise.resolve(JSON.parse(dec.decode(b)));
    if (!gzipOk()) { var ue = new Error('This device is too old to open the synced copy yet. Update iOS (Settings, General, Software Update), or your browser, then open polaris again. Nothing is lost.'); ue.needUpdate = true; throw ue; }
    return pipe(b.subarray(MAGIC.length), new DecompressionStream('gzip')).then(function (raw) { return JSON.parse(dec.decode(raw)); });
  }
  function seal(v, rev, obj) {
    var iv = crypto.getRandomValues(new Uint8Array(12));
    return pack(obj).then(function (bytes) { return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: enc.encode('pv1:' + v.id + ':' + rev) }, v.key, bytes); })
      .then(function (ct) { return { iv: b64u(iv), ct: b64u(ct) }; });
  }
  function unseal(v, rev, box) {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(box.iv), additionalData: enc.encode('pv1:' + v.id + ':' + rev) }, v.key, unb64u(box.ct))
      .then(function (pt) { return unpack(pt); }, function () { throw new Error('Could not unlock the synced copy. Check the code.'); });
  }
  function api(v, method, qs, body) {
    return fetch('/api/vault?id=' + v.id + (qs || ''), { method: method, cache: 'no-store', headers: Object.assign({ Authorization: 'Bearer ' + v.token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j.status = r.status; return j; }); });
  }
  var vaultP = null, updToasted = false;
  function vault() { var c = pairStore(); if (!c) return Promise.resolve(null); if (!vaultP) vaultP = readCode(c).then(derive); return vaultP; }
  function snapshot() { Store.snap({ at: C.now(), state: S }); }
  // What goes into the encrypted device-sync payload: his own items and his edits. Feed items that he has not edited
  // stay out: every device pulls the feed itself, so carrying 4,700 of them would only fill the 4 MiB cap.
  function keepSync(x) { return !(x && x.src === 'feed' && !x.edit); }
  function syncView(st) {
    var o = {}; Object.keys(st).forEach(function (k) { o[k] = st[k]; });
    o.topics = (st.topics || []).map(function (t) { var c = {}; Object.keys(t).forEach(function (k) { c[k] = t[k]; }); LISTS.forEach(function (l) { if (Array.isArray(t[l])) c[l] = t[l].filter(keepSync); }); return c; });
    FLISTS.forEach(function (k) { if (Array.isArray(st[k])) o[k] = st[k].filter(keepSync); });
    return o;
  }
  // pull, merge, push; on a stale write, go round again
  var epoch = 0;  // bumped by reset and pair-off, so a sync already in flight cannot write old data back
  function pairSync(quiet, tries) {
    tries = tries || 0;
    if (syncing && !tries) return Promise.resolve();
    syncing = true;
    var done = function () { syncing = false; }, gen = epoch, ran = false;
    var alive = function () { if (gen !== epoch) { var e = new Error('stopped'); e.stopped = true; throw e; } };
    return vault().then(function (v) {
      if (!v || gen !== epoch) { done(); return; }
      ran = true;
      var P = S.settings.pair || (S.settings.pair = {});
      return api(v, 'GET', '&since=' + (P.rev || '')).then(function (g) {
        if (g.status === 404) {
          if (P.synced) return seal(v, 1, syncView(S)).then(function (box) { alive(); return api(v, 'POST', '', box); }).then(function (r) { alive(); if (r.status !== 201) throw new Error('Could not sync just now. Your changes are saved here and will sync later.'); { P.rev = 1; P.at = C.now(); S.meta.dirty = false; Store.save(S); } });
          throw new Error('No synced copy yet. Open polaris on your other device first, so it can finish turning sync on.');
        }
        if (g.status === 401) throw new Error('That code does not match. Copy it again from your other device.');
        if (g.status !== 200) throw new Error('Sync is not reachable right now. Your changes are saved here and will sync later.');
        var theirsPrint = '';
        var step = g.unchanged ? Promise.resolve(false) : unseal(v, g.rev, g).then(function (theirs) {
          alive();
          if (C.validate(theirs).length) throw new Error('The synced copy is not a polaris file.');
          theirsPrint = C.fingerprint(theirs);
          var first = !P.synced, m = C.merge(S, theirs, P.synced ? (P.at || '') : ''); S = m.state; S.settings.pair = P; applyRemovedKnown();
          if (first) {  // restore onto this device: keep what is here, fill in what is missing
            if (!S.profile.name && theirs.profile && theirs.profile.name) S.profile.name = theirs.profile.name;
            if (!S.settings.setupDone && S.topics.length) { S.settings.setupDone = true; if (!S.settings.setupAt) S.settings.setupAt = C.now(); }
          }
          return m.clashes;
        });
        return step.then(function (clashes) {
          alive();
          var pulled = !g.unchanged, remoteRev = g.rev;
          var mustPush = S.meta.dirty || (pulled && C.fingerprint(syncView(S)) !== theirsPrint);
          var finish = function (rev) { P.rev = rev; P.at = C.now(); P.synced = true; S.meta.dirty = false; S.meta.lastSync = P.at; Store.save(S); render(); if (!Store.ok) throw new Error('This device is out of room'); if (clashes) toast('Synced. ' + clashes + ' clash' + (clashes > 1 ? 'es' : '') + ' held in your Inbox.', 4000); else if (!quiet) toast('Synced'); };
          if (!mustPush) { if (pulled) return finish(remoteRev); P.rev = remoteRev; P.at = C.now(); return; }  // nothing new to send: never write back what we just pulled
          return seal(v, remoteRev + 1, syncView(S)).then(function (box) { box.expectedRev = remoteRev; return api(v, 'PUT', '', box); }).then(function (r) {
            alive();
            if (r.status === 200) return finish(r.rev);
            if (r.status === 409 && tries < 3) { syncing = false; return pairSync(quiet, tries + 1); }
            throw new Error('Could not sync just now. Your changes are saved here and will sync later.');
          });
        });
      });
    }).then(function (x) { if (ran) syncOk(); return x; }, function (e) { if (e.stopped) throw e; if (e.needUpdate) syncUpdate(); else syncFail(plainErr(e)); if (route.name === 'settings') render(); else paintAlerts(); if (!quiet || (e.needUpdate && !updToasted)) { toast(e.message, 7000); if (e.needUpdate) updToasted = true; } throw e; }).then(done, function (e) { done(); if (!quiet) return; });
  }
  function pairStart() {
    if (!cryptoOk()) return toast('This browser cannot do encrypted sync. Open polaris from its icon or in Safari or Chrome.', 5000);
    var secret = crypto.getRandomValues(new Uint8Array(32));
    return makeCode(secret).then(function (code) {
      return derive(secret).then(function (v) {
        return seal(v, 1, syncView(S)).then(function (box) { return api(v, 'POST', '', box); }).then(function (r) {
          if (r.status !== 201) throw new Error(r.status === 503 ? 'Sync is not reachable right now. Try again in a minute.' : 'Could not turn on sync. Try again.');
          pairStore(code); vaultP = Promise.resolve(v);
          S.settings.dataMode = 'pair'; S.settings.pair = { rev: 1, at: C.now(), synced: true }; S.meta.dirty = false; Store.save(S);
          ui.pairShow = true; render(); saved('Sync is on. Now share your code to your other device.', 4000);
        });
      });
    }).catch(function (e) { toast(e.message, 5000); });
  }
  function pairJoin(code) {
    if (!cryptoOk()) return toast('This browser cannot do encrypted sync. Open polaris from its icon or in Safari or Chrome.', 5000);
    return readCode(code).then(function (secret) {
      return derive(secret).then(function (v) {
        return api(v, 'GET', '').then(function (g) {
          if (g.status === 404) throw new Error('No synced copy for this code yet. On your other device, tap Start first.');
          if (g.status === 401) throw new Error('That code does not match. Copy it again from your other device.');
          if (g.status !== 200) throw new Error('Sync is not reachable right now. Try again in a minute.');
          return unseal(v, g.rev, g).then(function () {
            snapshot();
            pairStore(String(code).replace(/\s+/g, '').match(/polaris1-[A-Za-z0-9_-]{43}-[a-f0-9]{4}/)[0]); vaultP = Promise.resolve(v);
            S.settings.dataMode = 'pair'; S.settings.pair = { rev: 0, at: '', synced: false }; S.meta.dirty = true;
            return pairSync(false);
          });
        });
      });
    }).then(function () { ui.pairJoin = false; if (pairStore()) ui.recCheck = true; render(); }).catch(function (e) { toast(e.message, 6000); });
  }
  function pairOff() { epoch++; pairStore(null); vaultP = null; S.settings.dataMode = 'device'; S.settings.pair = null; Store.save(S); render(); saved('Sync is off on this device. Everything stays here.'); }
  // Erase this device: the record, the GitHub token, the pair code, the recovery check and every sync marker
  function eraseDevice() {
    epoch++; clearTimeout(autoT); vaultP = null; ui.pairShow = false; ui.pairJoin = false; ui.recCheck = false;
    [TOKEN_KEY, PAIR_KEY, REC_KEY, SYNC_KEY, FEED_TOKEN_KEY, FEED_KEY, DROP_TOKEN_KEY, DROP_KEY, DROP_Q_KEY].forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
    Store.wipe(); Store.unreadable = false; S = C.emptyState(); Store.save(S);
  }
  function gh(path, opts) {
    var tok = Store.token(); if (!tok) return Promise.reject(new Error('No token saved on this device.'));
    opts = opts || {}; opts.headers = Object.assign({ Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, opts.headers || {});
    return fetch('https://api.github.com' + path, opts).then(function (r) {
      if (r.status === 404 && opts.method !== 'PUT') return null;
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) { var e = new Error((j && j.message) || ('GitHub said ' + r.status)); e.status = r.status; throw e; });
      return r.json();
    });
  }
  var syncing = false;
  function sync(quiet) {
    if (S.settings.dataMode === 'pair') { pairSync(quiet).catch(function () {}); return; }
    if (syncing) return; var g = S.settings.gh;
    if (!g.owner || !g.repo) { if (!quiet) toast('Add owner and repo first'); return; }
    if (quiet && !navigator.onLine) return;
    syncing = true; if (!quiet) toast('Syncing…'); var gen = epoch;
    var path = '/repos/' + encodeURIComponent(g.owner) + '/' + encodeURIComponent(g.repo) + '/contents/' + g.path.split('/').map(encodeURIComponent).join('/');
    var ref = '?ref=' + encodeURIComponent(g.branch || 'main'), merged = 0;
    function push(sha) {
      var body = { message: 'polaris sync ' + C.today() + ' ' + new Date().toTimeString().slice(0, 5), content: C.b64(JSON.stringify(S, null, 1)), branch: g.branch || 'main' };
      if (sha) body.sha = sha;
      return gh(path, { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    }
    gh(path + ref).then(function (remote) {
      if (gen !== epoch) return null;
      var sha = remote ? remote.sha : null;
      if (remote && sha !== S.meta.lastSyncSha) {
        var theirs; try { theirs = JSON.parse(C.unb64(remote.content)); } catch (e) { throw new Error('The file in your repo is not a polaris file.'); }
        var errs = C.validate(theirs); if (errs.length) throw new Error(errs[0]);
        var m = C.merge(S, theirs, S.meta.lastSync); S = m.state; merged = m.clashes;
      }
      if (gen !== epoch) return null;
      return push(sha);
    }).then(function (res) {
      if (gen !== epoch) return;
      S.meta.lastSync = C.now(); S.meta.lastSyncSha = res && res.content ? res.content.sha : ''; S.meta.lastBackup = C.now(); Store.save(S); if (Store.ok) syncOk(); render();
      if (Store.ok && (!quiet || merged)) toast(merged ? 'Synced. ' + merged + ' clash' + (merged > 1 ? 'es' : '') + ' held in your Inbox.' : 'Synced', 3500);
    }).catch(function (e) {
      syncFail(plainErr(e, 'GitHub')); if (route.name === 'settings') render();
      if (quiet && e.status === 409) return;
      toast(e.status === 409 ? 'Changed on another device mid-sync. Try again.' : e.status === 401 ? 'GitHub did not accept the token.' : e.status === 403 ? 'The token cannot write to this repo.' : 'Sync failed: ' + e.message, 4500);
    }).then(function () { syncing = false; });
  }

  // ---------- one merge path for Import backup and the repo feed ----------
  // A topic you already have under the same name keeps its own record, so homes never double up; items that point at a
  // topic by id follow it to the topic's id here. Then the normal merge (newer wins, a real clash is held in the Inbox).
  function remapTopics(j) {
    var have = {}; live(S.topics).forEach(function (t) { have[C.slug(t.name)] = t.id; });
    var remap = {};
    (j.topics || []).forEach(function (t) { var id = have[C.slug(t.name)]; if (id && id !== t.id) { remap[t.id] = id; t.id = id; } });
    ['waiting', 'vault', 'log', 'reviews'].forEach(function (k) { (j[k] || []).forEach(function (x) { if (x && x.topic && remap[x.topic]) x.topic = remap[x.topic]; }); });
  }
  function mergeIncoming(j, since) {
    remapTopics(j);
    var m = C.merge(S, j, since || ''); S = m.state; return m;
  }

  // ---------- feed items are feed-owned; his edits to them are his ----------
  var LISTS = ['start', 'decisions', 'ideas', 'conflicts', 'questions', 'sources', 'progress'], FLISTS = ['waiting', 'vault', 'log'];
  // the fields a person can change on a line; two lines with the same pick say the same thing
  var EF = ['text', 'title', 'words', 'other', 'answer', 'answered', 'status', 'who', 'said', 'chat', 'base', 'file', 'type', 'fix', 'resolution', 'doneOn', 'done', 'superseded', 'locked', 'archived', 'pinned', 'notes'];
  function pickF(x) { var o = {}; EF.forEach(function (k) { var v = x[k]; if (v !== undefined && v !== null && v !== '' && v !== false) o[k] = v; }); return o; }
  function sameF(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
  function sig(x) { var o = {}; Object.keys(x).sort().forEach(function (k) { if (k !== 'updated' && k !== 'src' && k !== 'edit') o[k] = x[k]; }); return JSON.stringify(o); }
  function findAny(id) {
    var hit = null;
    S.topics.forEach(function (t) { LISTS.forEach(function (l) { (t[l] || []).forEach(function (x) { if (x.id === id) hit = { x: x, arr: t[l], list: l, t: t }; }); }); });
    FLISTS.forEach(function (k) { (S[k] || []).forEach(function (x) { if (x.id === id) hit = { x: x, arr: S[k], list: k, t: x.topic ? topicById(x.topic) : null }; }); });
    return hit;
  }
  function feedIndex() {
    var idx = {};
    S.topics.forEach(function (t) { LISTS.forEach(function (l) { (t[l] || []).forEach(function (x) { idx[x.id] = { x: x, arr: t[l], list: l, t: t }; }); }); });
    FLISTS.forEach(function (k) { (S[k] || []).forEach(function (x) { idx[x.id] = { x: x, arr: S[k], list: k, t: null }; }); });
    return idx;
  }
  function editTexts(o) { return String(o.text || o.title || ''); }
  // queue what he changed on a feed item: old text, new text, the item id and the time
  function queueEdit(x, before, after, list, t) {
    var oldD = {}, newD = {};
    EF.forEach(function (k) { if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) { if (k in before) oldD[k] = before[k]; if (k in after) newD[k] = after[k]; } });
    dropAdd({ type: 'edit', item_id: x.id, list: list, topic: t ? { id: t.id, name: t.name } : null, old_text: editTexts(before), new_text: editTexts(after), old: oldD, 'new': newD });
  }
  // run an edit on one line; if it is a feed line, keep his version, mark it "edited here" and queue it
  function tracked(x, list, t, fn) {
    var b = x && x.src === 'feed' ? pickF(x) : null, r = fn();
    if (b) {
      var a = pickF(x); if (sameF(a, b)) return r;
      if (!x.edit) x.edit = { base: b, at: C.now(), feedNew: null };
      x.edit.at = C.now();
      queueEdit(x, b, a, list, t);
      if (sameF(a, x.edit.base) && !x.edit.feedNew && !x.edit.removed) delete x.edit;  // changed back to the feed's own words
    }
    return r;
  }
  // the feed spoke about a line he edited: keep his, never overwrite, show both
  function feedAgainstEdit(x, f, res) {
    var e = x.edit, fp = pickF(f), cur = pickF(x);
    if (sameF(fp, cur)) { delete x.edit; x.src = 'feed'; res.marked++; return; }  // the feed caught up: his edit was filed
    if (sameF(fp, e.base)) { if (e.feedNew) { e.feedNew = null; res.marked++; } return; }  // the feed has not moved since he edited
    if (!e.feedNew || !sameF(e.feedNew, fp)) { e.feedNew = fp; e.feedAt = f.updated || ''; res.held++; }
    if (e.removed) e.removed = false;
  }
  // The feed merge. Lines from the feed are feed-owned: the feed wins on them. His own captures are never touched.
  // A feed line he edited keeps his version (marked, queued); the feed's newer version is kept beside it until it is filed.
  // Retiring old ids: a removed id is dropped only if the line is the feed's (never one he added: those carry a device marker;
  // never one he touched by hand, which is kept). If he touched it (ticked it done, pinned it, noted it) and a new line with
  // the same words sits in the same topic, his marks move to the new line in the same step. The whole pull runs on a copy and
  // swaps in at the end, so counts never dip. If one pull would retire more than a quarter of the feed's lines it is held.
  var CARRY = ['done', 'doneOn', 'pinned', 'notes', 'answer', 'answered', 'resolution', 'superseded', 'locked', 'archived'];
  function normText(x) { return String(x.text || x.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
  function touchedByHand(x) { return !!(x.edit || (x.updated || '') > (x.created || '')); }
  function feedIncoming(j, opts) {
    opts = opts || {};
    remapTopics(j);
    delete j.inbox; delete j.reviews;  // the feed never writes into his Inbox or reviews
    var removed = {}; (Array.isArray(j.removed) ? j.removed : []).forEach(function (id) { if (typeof id === 'string' && id) removed[id] = 1; });
    var res = { added: 0, changed: 0, removed: 0, held: 0, marked: 0, clashes: 0, carried: 0, kept: 0 };
    // new lines by topic + words, for carrying his marks over
    var idx0 = feedIndex(), fresh = {};
    function key(list, tid, x) { return list + '|' + tid + '|' + normText(x); }
    (j.topics || []).forEach(function (t) { LISTS.forEach(function (l) { (t[l] || []).forEach(function (f) { if (f && f.id && !idx0[f.id] && !removed[f.id]) (fresh[key(l, t.id, f)] = fresh[key(l, t.id, f)] || []).push(f); }); }); });
    FLISTS.forEach(function (k) { (j[k] || []).forEach(function (f) { if (f && f.id && !idx0[f.id] && !removed[f.id]) (fresh[key(k, f.topic || '', f)] = fresh[key(k, f.topic || '', f)] || []).push(f); }); });
    // plan: what would be dropped, carried, kept (no change yet)
    var plan = { drop: [], carry: [], keep: [], flag: [] }, eligible = 0;
    Object.keys(idx0).forEach(function (id) { if (!idx0[id].x.dev) eligible++; });
    Object.keys(removed).forEach(function (id) {
      var L = idx0[id]; if (!L) return;
      if (L.x.dev) return;  // his own capture: never
      if (L.x.edit) { plan.flag.push(L); return; }
      if (!touchedByHand(L.x)) { plan.drop.push(L); return; }
      var tid = L.t ? L.t.id : (L.x.topic || ''), f = (fresh[key(L.list, tid, L.x)] || []).shift();  // same words twice in one topic: matched in order
      if (f) plan.carry.push({ L: L, f: f }); else plan.keep.push(L);
    });
    var nDrop = plan.drop.length + plan.carry.length;
    if (!opts.allowMass && nDrop >= 10 && nDrop > 0.25 * eligible) return { held: { n: nDrop, of: eligible } };
    // apply, all on a copy, swapped in only if it all went through
    var keepS = S;
    try {
      S = JSON.parse(JSON.stringify(S));
      var idx = feedIndex(), sidx = {}; Object.keys(idx).forEach(function (id) { sidx[id] = idx[id]; });
      plan.flag.forEach(function (P0) { var L = sidx[P0.x.id]; if (L && !L.x.edit.removed) { L.x.edit.removed = true; res.held++; } });
      plan.keep.forEach(function (P0) { var L = sidx[P0.x.id]; if (L) { L.x.dev = L.x.dev || deviceId(); res.kept++; } });  // his, by hand: now plainly his own
      plan.carry.forEach(function (c) {
        var f = c.f, o = c.L.x, base = pickF(f), moved = false;
        CARRY.forEach(function (k) { if (o[k] !== undefined && o[k] !== null && o[k] !== '' && o[k] !== false && JSON.stringify(o[k]) !== JSON.stringify(f[k])) { f[k] = o[k]; moved = true; } });
        if (moved) { f.src = 'feed'; f.edit = { base: base, at: C.now(), feedNew: null }; queueEdit(f, base, pickF(f), c.L.list, c.L.t); res.carried++; }
      });
      plan.carry.concat(plan.drop.map(function (L) { return { L: L }; })).forEach(function (c) {
        var L = sidx[c.L.x.id]; if (!L) return; var i = L.arr.indexOf(L.x); if (i >= 0) { L.arr.splice(i, 1); res.removed++; }
      });
      idx = feedIndex();
      function handle(arr) {
        var keep = [];
        (arr || []).forEach(function (f) {
          if (!f || typeof f !== 'object' || !f.id || removed[f.id]) return;
          var L = idx[f.id], hadEdit = !!f.edit;
          if (!L) { f.src = 'feed'; keep.push(f); res.added++; return; }
          var x = L.x; f.src = 'feed';
          if (x.edit) { feedAgainstEdit(x, f, res); return; }
          if (x.dev) return;  // his own capture, even with a feed id: never touched
          if (x.src === 'feed') { if (sig(x) !== sig(f)) { L.arr[L.arr.indexOf(x)] = f; L.x = f; res.changed++; } return; }
          // a copy from before lines were marked (an earlier file import): same words, it is the feed's now
          if (sig(x) === sig(f)) { x.src = 'feed'; res.marked++; return; }
          if ((x.updated || '') > (f.updated || '')) {  // he changed it here before this update: his edit stands and is queued
            x.src = 'feed'; x.edit = { base: pickF(f), at: x.updated || C.now(), feedNew: null };
            queueEdit(x, pickF(f), pickF(x), L.list, L.t); res.held++; return;
          }
          L.arr[L.arr.indexOf(x)] = f; L.x = f; res.changed++;
        });
        return keep;
      }
      (j.topics || []).forEach(function (t) { LISTS.forEach(function (l) { if (Array.isArray(t[l])) t[l] = handle(t[l]); }); });
      FLISTS.forEach(function (k) { if (Array.isArray(j[k])) j[k] = handle(j[k]); });
      var m = C.merge(S, j, ''); S = m.state; res.clashes = m.clashes;
    } catch (e) { S = keepS; throw e; }
    return { res: res, removedIds: Object.keys(removed) };
  }
  // after a device sync, a line the feed has removed must not come back from an older copy
  function applyRemovedKnown() {
    var rm = feedCfg().removed; if (!rm || !rm.length) return 0;
    var set = {}, n = 0; rm.forEach(function (id) { set[id] = 1; });
    function f(arr) { if (!Array.isArray(arr)) return arr; var out = arr.filter(function (x) { return !(set[x.id] && !x.dev && !x.edit); }); n += arr.length - out.length; return out; }
    S.topics.forEach(function (t) { LISTS.forEach(function (l) { t[l] = f(t[l]); }); });
    FLISTS.forEach(function (k) { S[k] = f(S[k]); });
    return n;
  }
  // chip, line and button helpers for lines he edited
  function dropQueued(id) { return dropQ().some(function (e) { return e.item_id === id; }); }
  function editTag(x) { return x.edit ? '<span class="tag edited">edited here</span> ' : ''; }
  function editBlock(x) {
    if (!x.edit) return '';
    var e = x.edit, h = '<div class="feedboth small">' + (dropQueued(x.id) ? 'Waiting to send to your drop repo.' : 'Sent to your drop repo.');
    if (e.feedNew && !sameF(e.feedNew, pickF(x))) h += '<div class="theirs"><b>The feed now says:</b> ' + esc(editTexts(e.feedNew)) + (e.feedNew.words ? ' <span class="dim">“' + esc(e.feedNew.words) + '”</span>' : '') + '</div><div class="dim">Both stay until your edit is filed.</div><button class="btn sm ghost" data-act="edit-take-feed" data-v="' + esc(x.id) + '">Use the feed\'s</button>';
    if (e.removed) h += '<div class="theirs">The feed has removed this line. Yours stays until your edit is filed.</div><button class="btn sm ghost" data-act="edit-drop-removed" data-v="' + esc(x.id) + '">Remove it</button>';
    return h + '</div>';
  }

  // ---------- feed from my repos (pull only) ----------
  // Pulls a polaris backup file (the feed) from a repo the user owns with a READ-ONLY token and merges it in through
  // mergeIncoming. The token and the feed settings live in their own localStorage keys on this device: they are never part
  // of the record, so they are never synced, never in an export or a backup. This code only ever sends GET requests.
  var FEED_TOKEN_KEY = 'polaris.feed.token', FEED_KEY = 'polaris.feed', FEED_EVERY = 30 * 60 * 1000, feeding = false;
  function feedToken(v) {
    try { if (v === undefined) return localStorage.getItem(FEED_TOKEN_KEY) || ''; if (v) localStorage.setItem(FEED_TOKEN_KEY, v); else localStorage.removeItem(FEED_TOKEN_KEY); } catch (e) { return ''; }
  }
  function feedCfg() {
    var o = {}; try { o = JSON.parse(localStorage.getItem(FEED_KEY) || '{}') || {}; } catch (e) {}
    return Object.assign({ slug: 'argorodrigo/polaris-personal', path: 'feed/polaris-feed.json', etag: '', lastPull: '', lastChange: '', lastNote: '', errAt: '', errMsg: '', generatedAt: '', removed: [], held: null }, o);
  }
  function putFeedCfg(o) { try { localStorage.setItem(FEED_KEY, JSON.stringify(o)); } catch (e) {} }
  function feedStatus() {
    var c = feedCfg(), h = '';
    if (c.errAt && (!c.lastPull || c.errAt > c.lastPull)) h += '<span class="tag warn">Feed error</span> ' + esc(c.errMsg || 'Something went wrong') + ' (' + esc(fmtAt(c.errAt)) + '). ';
    h += c.lastPull ? 'Feed: last pulled ' + esc(fmtAt(c.lastPull)) + '.' : 'Feed: not pulled yet.';
    if (c.lastNote) h += ' ' + esc(c.lastNote);
    if (c.held) h += ' <span class="tag warn">Held</span> The feed wants to retire ' + c.held.n + ' of your ' + c.held.of + ' feed lines (old ids). Nothing was changed. Tap Apply to retire them and add the new ones in one step; any line you ticked, pinned or edited moves to its new line.';
    return h;
  }
  function paintFeed() { var el = document.getElementById('feed-status'); if (el) el.innerHTML = feedStatus(); }
  function feedErr(e) {
    var st = e && e.status, m = String((e && e.message) || '');
    if (st === 401) return 'GitHub did not accept the token';
    if (st === 403) return e.limited ? 'GitHub rate limit reached, it will try again' : 'The token cannot read this repo';
    if (st === 404) return 'Not found: check owner/repo and the file path, and that the token can see the repo';
    if (st) return 'GitHub said ' + st;
    if (e && e.notFeed) return 'The file there is not a polaris feed';
    if (e instanceof TypeError || /failed to fetch|networkerror|load failed|network request/i.test(m)) return 'Could not reach GitHub (offline?)';
    return (m.split(/(?<=[.!?])\s/)[0].replace(/[.!?]+$/, '') || 'Something went wrong').slice(0, 90);
  }
  // id -> updated for every item, to count what a pull changed
  function itemStamps(st) {
    var d = {}; (st.topics || []).forEach(function (t) { d['t:' + t.id] = t.updated || ''; ['start', 'decisions', 'ideas', 'conflicts', 'questions', 'sources', 'progress'].forEach(function (c) { (t[c] || []).forEach(function (x) { d[t.id + c + x.id] = x.updated || ''; }); }); });
    ['waiting', 'vault'].forEach(function (k) { (st[k] || []).forEach(function (x) { d[k + x.id] = x.updated || ''; }); });
    return d;
  }
  function feedPull(manual, allowMass) {
    var tok = feedToken(); if (feeding) return Promise.resolve();
    if (!tok) { if (manual) toast('Add a read-only token first'); return Promise.resolve(); }
    var c = feedCfg(), mm = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(String(c.slug || '').trim()), gen = epoch;
    function fail(msg) { var o = feedCfg(); o.errAt = C.now(); o.errMsg = msg; putFeedCfg(o); paintFeed(); paintAlerts(); if (manual) toast('Feed: ' + msg, 5000); }
    if (!mm) { fail('Use owner/repo, like argorodrigo/polaris-personal'); return Promise.resolve(); }
    if (!navigator.onLine) { fail('You are offline, it will try again'); return Promise.resolve(); }
    var url = 'https://api.github.com/repos/' + encodeURIComponent(mm[1]) + '/' + encodeURIComponent(mm[2]) + '/contents/' + String(c.path || 'feed/polaris-feed.json').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
    var headers = { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (c.etag) headers['If-None-Match'] = c.etag;
    feeding = true;
    return fetch(url, { method: 'GET', headers: headers, cache: 'no-store' }).then(function (r) {
      if (r.status === 304) return { same: true };
      if (!r.ok) { var e = new Error('GitHub said ' + r.status); e.status = r.status; e.limited = r.headers.get('x-ratelimit-remaining') === '0'; throw e; }
      return r.text().then(function (txt) { return { etag: r.headers.get('ETag') || '', txt: txt }; });
    }).then(function (res) {
      if (gen !== epoch) return;
      var o = feedCfg(), now = C.now(), since = o.lastPull || '';
      if (res.same) { o.lastPull = now; o.errAt = ''; o.errMsg = ''; putFeedCfg(o); paintFeed(); paintAlerts(); if (manual) toast('Feed: nothing new'); return; }
      var j; try { j = JSON.parse(res.txt); } catch (x) { var e1 = new Error('not json'); e1.notFeed = true; throw e1; }
      var errs = C.validate(j); if (errs.length || !Array.isArray(j.topics)) { var e2 = new Error(errs[0] || 'not a feed'); e2.notFeed = true; throw e2; }
      var fm = feedIncoming(j, { allowMass: !!allowMass });
      if (fm.held) {  // too many retirements in one pull: nothing is applied, he is asked
        o.lastPull = now; o.errAt = ''; o.errMsg = ''; o.held = { n: fm.held.n, of: fm.held.of, at: now }; o.etag = '';
        if (j.generated_at) o.generatedAt = String(j.generated_at);
        putFeedCfg(o); if (route.name === 'settings' && !document.getElementById('scrim') && !/^(input|textarea|select)$/i.test((document.activeElement || {}).tagName || '')) render(); else paintFeed(); paintAlerts(); if (manual) toast('Feed: ' + fm.held.n + ' old lines are due to be retired. Nothing changed. See Settings.', 6000);
        return;
      }
      o.held = null;
      var m = fm.res, added = m.added, changed = m.changed + m.removed;
      if (added || changed || m.clashes || m.held || m.marked) save();
      o.etag = res.etag; o.lastPull = now; o.errAt = ''; o.errMsg = '';
      if (j.generated_at) o.generatedAt = String(j.generated_at); o.heads = j.source_heads || o.heads || null;
      if (fm.removedIds.length) { var seen = {}; o.removed = (o.removed || []).concat(fm.removedIds).filter(function (id) { return seen[id] ? false : (seen[id] = 1); }).slice(-5000); }
      if (added || changed) { o.lastChange = now; o.lastNote = 'Last change: ' + added + ' new, ' + changed + ' updated.'; }
      putFeedCfg(o);
      var ae = document.activeElement, typing = ae && /^(input|textarea|select)$/i.test(ae.tagName);
      if ((added || changed) && !typing && ['capture', 'setup'].indexOf(route.name) < 0 && !document.getElementById('scrim')) render(); else paintFeed();
      paintAlerts();
      if (added || changed || m.held || manual) saved(added || changed || m.held ? 'Feed: ' + added + ' new, ' + m.changed + ' updated' + (m.removed ? ', ' + m.removed + ' removed' : '') + (m.held ? '. ' + m.held + ' of your edits sit beside a newer feed line.' : '') : 'Feed: nothing new', 4000);
    }).catch(function (e) { if (gen === epoch) fail(feedErr(e)); }).then(function () { feeding = false; });
  }
  // ---------- send my edits and captures (write-back to a small drop repo) ----------
  // Every capture, every edit to a feed line and every "Save from Claude" block becomes one JSON file, inbox/<date>/<id>.json,
  // created (never overwritten) in the drop repo with a write token that lives only on this device, in its own key: never in
  // the record, so never synced, exported or backed up. A Claude session files the drops into the real records. The records
  // repo stays read-only to the app. The queue is kept on the device and retried with a growing wait until it lands.
  var DROP_TOKEN_KEY = 'polaris.drop.token', DROP_KEY = 'polaris.drop', DROP_Q_KEY = 'polaris.drop.q', dropBusy = false, dropTimer = 0;
  function dropToken(v) {
    try { if (v === undefined) return localStorage.getItem(DROP_TOKEN_KEY) || ''; if (v) localStorage.setItem(DROP_TOKEN_KEY, v); else localStorage.removeItem(DROP_TOKEN_KEY); } catch (e) { return ''; }
  }
  function dropCfg() {
    var o = {}; try { o = JSON.parse(localStorage.getItem(DROP_KEY) || '{}') || {}; } catch (e) {}
    return Object.assign({ slug: 'argorodrigo/polaris-drop', sentAt: '', errAt: '', errMsg: '', tries: 0, nextAt: 0, stop: '' }, o);
  }
  function putDropCfg(o) { try { localStorage.setItem(DROP_KEY, JSON.stringify(o)); } catch (e) {} }
  function dropQ() { try { var q = JSON.parse(localStorage.getItem(DROP_Q_KEY) || '[]'); return Array.isArray(q) ? q : []; } catch (e) { return []; } }
  function putDropQ(q) { try { localStorage.setItem(DROP_Q_KEY, JSON.stringify(q)); return true; } catch (e) { return false; } }
  function dropAdd(entry) {
    entry.v = 1; entry.id = C.uid(); entry.at = C.now(); entry.dev = deviceId();
    var q = dropQ(); q.push(entry);
    if (!putDropQ(q)) { toast('Could not queue this to send: this device is out of room. Export a backup now.', 6000); return; }
    paintDrop(); dropKick(false);
  }
  function qCaptures(items, source) {
    items.forEach(function (i) { dropAdd({ type: 'capture', source: source, item_id: i.id, item: { topic: i.topic || '', kind: i.kind || '', said: i.said || '', chat: i.chat || '', words: i.words || '', proposal: i.proposal || '', base: i.base || '' } }); });
  }
  function dropErr(e) {
    var st = e && e.status;
    if (st === 401) return 'GitHub did not accept the token';
    if (st === 403) return e.limited ? 'GitHub rate limit reached, it will try again' : 'The token cannot write to this repo';
    if (st === 404) return 'Not found: check the repo name, and that the token can see it';
    if (st === 409) return 'GitHub was busy, it will try again';
    if (st) return 'GitHub said ' + st;
    if (e && e.plain) return e.message;
    return 'Could not reach GitHub (offline?)';
  }
  function dropSend(e) {
    var c = dropCfg(), mm = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(String(c.slug || '').trim()), tok = dropToken();
    if (!mm) { var er = new Error('Use owner/repo, like argorodrigo/polaris-drop'); er.plain = true; er.fatal = true; er.stop = 'repo'; return Promise.reject(er); }
    if (!navigator.onLine) { var eo = new Error('You are offline, it will try again'); eo.plain = true; return Promise.reject(eo); }
    var path = ['inbox', String(e.at || C.now()).slice(0, 10), e.id + '.json'].map(encodeURIComponent).join('/');
    var url = 'https://api.github.com/repos/' + encodeURIComponent(mm[1]) + '/' + encodeURIComponent(mm[2]) + '/contents/' + path;
    var body = { message: 'polaris capture ' + e.id, content: C.b64(JSON.stringify(e, null, 1) + '\n') };  // create only: no sha, so GitHub refuses to overwrite
    return fetch(url, { method: 'PUT', cache: 'no-store', headers: { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (r) {
      if (r.status === 200 || r.status === 201) return;
      return r.json().catch(function () { return {}; }).then(function (j) {
        var m = String((j && j.message) || '');
        if (r.status === 422 && /sha/i.test(m)) return;  // that file is already there: an earlier try landed
        var x = new Error('GitHub said ' + r.status); x.status = r.status; x.limited = r.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(m);
        if (r.status === 401 || (r.status === 403 && !x.limited)) { x.fatal = true; x.stop = 'token'; }
        throw x;
      });
    });
  }
  function dropRun() {
    if (dropBusy) return; dropBusy = true;
    (function next() {
      var q = dropQ();
      if (!q.length) { dropBusy = false; var c0 = dropCfg(); c0.errAt = ''; c0.errMsg = ''; c0.tries = 0; c0.nextAt = 0; c0.stop = ''; putDropCfg(c0); paintDrop(); return; }
      var e = q[0];
      dropSend(e).then(function () {
        putDropQ(dropQ().filter(function (x) { return x.id !== e.id; }));
        var c = dropCfg(); c.sentAt = C.now(); c.errAt = ''; c.errMsg = ''; c.tries = 0; c.nextAt = 0; c.stop = ''; putDropCfg(c); paintDrop(); next();
      }, function (err) {
        dropBusy = false; var c = dropCfg(); c.errAt = C.now(); c.errMsg = dropErr(err); c.tries = (c.tries || 0) + 1;
        if (err && err.fatal) { c.stop = err.stop || 'token'; c.nextAt = 0; } else c.nextAt = Date.now() + Math.min(600000, 5000 * Math.pow(3, c.tries - 1));  // 5 s, 15 s, 45 s ... 10 min
        putDropCfg(c); paintDrop(); if (!(err && err.fatal)) dropKick(false);
      });
    })();
  }
  // start sending now (force), or when the wait after a failure is over
  function dropKick(force) {
    clearTimeout(dropTimer);
    var q = dropQ(), c = dropCfg(); if (!q.length || !dropToken()) { paintDrop(); return; }
    if (c.stop && !force) { paintDrop(); return; }
    var wait = force ? 0 : Math.max(0, (c.nextAt || 0) - Date.now());
    if (wait > 0) { dropTimer = setTimeout(function () { dropKick(false); }, Math.min(wait, 2147483000)); paintDrop(); return; }
    dropRun();
  }
  function dropStatus() {
    var q = dropQ(), c = dropCfg(), tok = dropToken(), h = '';
    if (q.length) {
      h += '<span class="tag warn">Waiting to send (' + q.length + ')</span> ';
      if (!tok) h += 'Add the drop token to send ' + (q.length > 1 ? 'them' : 'it') + '.';
      else if (c.errAt) h += esc(c.errMsg || 'Something went wrong') + (c.stop ? '. Check it and tap Send now.' : '. It will try again on its own.');
    } else if (tok && c.sentAt) h += '<span class="tag ok">Sent</span> Last sent ' + esc(fmtAt(c.sentAt)) + '.';
    else h += 'Nothing to send yet.';
    return h;
  }
  function dropCard() {
    var dc = dropCfg(), dt = dropToken();
    return '<div class="card" id="drop-card"><h2>Send my edits and captures to</h2><p class="small dim">Your edits to feed lines and everything you save from Claude go to a small private repo, one file each. A Claude session files them into your real records. Make a fine-grained token for that one repo with Contents set to Read and write. It stays on this device only: it is never synced and never goes into a backup or export. Your records repo stays read-only to polaris.</p>' +
      '<div class="row"><div style="flex:1;min-width:220px"><label for="dr-repo">Owner / repo</label><input type="text" id="dr-repo" value="' + esc(dc.slug) + '" autocapitalize="off" spellcheck="false"></div></div>' +
      '<label for="dr-token">Write token ' + (dt ? '(saved on this device)' : '') + '</label><input type="password" id="dr-token" placeholder="' + (dt ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022  leave blank to keep' : 'github_pat_\u2026') + '" autocomplete="off">' +
      '<div class="row" style="margin-top:12px"><button class="btn primary" data-act="drop-save">Save and send now</button><button class="btn" data-act="drop-send">Send now</button>' + (dt ? '<button class="btn danger" data-act="drop-forget">Forget token</button>' : '') + '</div>' +
      '<p class="small dim" id="drop-status" style="margin-top:10px">' + dropStatus() + '</p></div>';
  }
  function paintDrop() { var el = document.getElementById('drop-status'); if (el) el.innerHTML = dropStatus(); paintAlerts(); }

  // ---------- Home chips: stale feed, feed error, drops waiting ----------
  function feedAge() {
    var c = feedCfg(); if (!feedToken()) return null;
    if (c.errAt && (!c.lastPull || c.errAt > c.lastPull)) return { err: true };
    var ms = c.generatedAt ? Date.now() - Date.parse(c.generatedAt) : NaN;
    if (ms === ms && ms > 3 * 3600000) { var h = Math.floor(ms / 3600000); return { text: 'Feed ' + (h >= 48 ? Math.floor(h / 24) + 'd' : h + 'h') + ' old' }; }
    return null;
  }
  function chipsHtml() {
    var h = '', fa = feedAge(), n = dropQ().length;
    if (feedCfg().held && feedToken()) h += '<a class="chip stale" id="chip-hold" href="#settings" role="status">Feed: ' + feedCfg().held.n + ' removals waiting for you</a>';
    if (fa) h += '<a class="chip stale" id="chip-feed" href="#settings" role="status">' + (fa.err ? 'Feed error' : esc(fa.text)) + '</a>';
    if (n) h += '<a class="chip" id="chip-drop" href="#settings" role="status">Waiting to send (' + n + ')</a>';
    return h;
  }
  function alertsHtml() {
    var h = '';
    if (Store.noIdb) h += '<div class="card warnbox" id="storage-warn" role="alert"><h3 style="margin:0 0 4px"><span class="tag warn">Storage limited</span> This browser is not letting polaris use its main storage</h3><p class="small dim" style="margin:0">polaris is saving into a small 5 MB space instead, and your record may not fit once the feed is in. Nothing is lost yet. Open polaris from its Home Screen icon (Share, then Add to Home Screen), leave Private Browsing, or update iOS, then reopen it. Until then, export a backup now and then.</p></div>';
    if (needsUpdate()) h += '<div class="card warnbox" id="upd-notice"><span class="tag">Update needed</span> <span class="small">' + esc(UPD_TEXT) + '</span></div>';
    return h + '<div class="chips" id="home-chips">' + chipsHtml() + '</div>';
  }
  function paintAlerts() { var el = document.getElementById('home-alerts'); if (el) el.innerHTML = alertsHtml(); }

  // ---------- events ----------
  var ACT = {
    'edit-take-feed': function (v) {
      var L = findAny(v); if (!L || !L.x.edit || !L.x.edit.feedNew) return;
      var fn = L.x.edit.feedNew; EF.forEach(function (k) { if (k in fn) L.x[k] = fn[k]; else delete L.x[k]; });
      delete L.x.edit; touch(L.x); save(); render(); saved('Using the feed\'s version');
    },
    'edit-drop-removed': function (v) {
      var L = findAny(v); if (!L) return;
      confirmBox('Remove this line?', 'The feed removed it. Your edit was already sent to your drop repo.', 'Remove it', function () { var i = L.arr.indexOf(L.x); if (i >= 0) L.arr.splice(i, 1); save(); render(); });
    },
    'drop-save': function () {
      var c = dropCfg(), slug = document.getElementById('dr-repo').value.trim() || 'argorodrigo/polaris-drop';
      c.slug = slug; c.stop = ''; c.nextAt = 0; c.tries = 0; putDropCfg(c);
      var t = document.getElementById('dr-token').value.trim(); if (t) dropToken(t);
      render(); toast(dropToken() ? 'Saved. Sending what is waiting.' : 'Saved. Add the token to send.'); dropKick(true);
    },
    'drop-send': function () { var c = dropCfg(); c.stop = ''; c.nextAt = 0; c.tries = 0; putDropCfg(c); if (!dropToken()) toast('Add the write token first'); else if (!dropQ().length) toast('Nothing waiting to send'); dropKick(true); },
    'drop-forget': function () { confirmBox('Forget the drop token?', 'It is removed from this device. What is waiting to send stays queued here. Your record is untouched.', 'Forget it', function () { dropToken(null); render(); toast('Drop token removed from this device'); }); },
    close: function () { closeModal(); pending = null; nextSup(); },
    'confirm-yes': function () { var p = pending; closeModal(); pending = null; if (p) p(); },
    'form-save': function () { if (pending && pending() !== false) { closeModal(); pending = null; save(); render(); nextSup(); } },
    'load-example': function () {
      if (S.topics.length) confirmBox('Add example topics?', 'This adds three made-up topics (Garden, Trip to Lisbon, Work) next to yours. You can archive them later.', 'Add them', function () { exampleData(); save(); go('home'); });
      else { exampleData(); S.settings.setupDone = true; if (!S.settings.setupAt) S.settings.setupAt = C.now(); save(); go('home'); saved('Example loaded. Look around.'); }
    },
    'copy-handoff': function () { copy(handoffPrompt()); },
    'copy-harvest': function () { copy(harvestPrompt()); },
    'quick-save': function () {
      function done(txt) {
        var r = C.parseHandoff(txt || '', { chat: 'Claude' });
        if (!r.items.length) { ui.capture = { text: txt || '', chat: '', result: null }; toast('No POLARIS box on your clipboard. Copy Claude\'s whole reply, then tap again.', 5000); go('capture'); return; }
                qCaptures(r.items, 'save-from-claude'); r.items.forEach(function (i) { S.inbox.push(i); }); var n = applyAll(r.items, { ask: true }), hn = ui.heldNew.n, hnames = ui.heldNew.names, left = r.items.filter(function (i) { return i.status === 'proposed'; }).length;
        if (!Store.ok) { toast('Not saved: this device is out of room. Export a backup in Settings.', 6000); render(); return; }
        var names = {};
        r.items.forEach(function (i) { if (i.status === 'applied' && i.topic) { var t = topicByName(i.topic); if (t) names[t.name] = 1; } });
        var where = Object.keys(names);
        var msg = n ? 'Filed ' + n + ' under ' + (where.length ? where.slice(0, 3).join(', ') + (where.length > 3 ? ' +' + (where.length - 3) : '') : 'your record') : 'Nothing filed yet';
        if (hn) msg += '. ' + hn + ' held for ' + (hnames.length === 1 ? 'a new topic, ' : 'new topics, ') + hnames.slice(0, 3).join(', ') + (hnames.length > 3 ? ' +' + (hnames.length - 3) : '') + ': tap Make this topic in your Inbox';
        if (left) msg += '. ' + left + ' waiting in your Inbox';
        if (r.errors.length) msg += '. ' + r.errors.length + ' line' + (r.errors.length === 1 ? '' : 's') + ' needed a guess, check the Log';
        if (r.errors.length) S.log.push(newItem({ type: 'ledger', text: 'Save from Claude: ' + r.errors.join(' '), fix: '', said: C.today(), status: 'open' }));
        save(); if (Store.ok) toast(msg + '.', 6000); render();
      }
      if (navigator.clipboard && navigator.clipboard.readText && window.isSecureContext) navigator.clipboard.readText().then(done, function () { go('capture'); toast('Paste the reply here'); });
      else { go('capture'); toast('Paste the reply here'); }
    },
    'move-copy': function () { copy('POLARIS STATE v1\n' + JSON.stringify(S)); },
    'move-paste': function () {
      function take(txt) {
        txt = String(txt || '').replace(/^\s*POLARIS STATE v1\s*/, '');
        var j; try { j = JSON.parse(txt); } catch (e) { toast('Nothing to bring over. On the other device, tap Copy my polaris first.', 5000); return; }
        var errs = C.validate(j); if (errs.length) { toast(errs[0], 5000); return; }
        var m = C.merge(S, j, ''); S = m.state; save(); render(); saved('Brought over and merged' + (m.clashes ? '. ' + m.clashes + ' clashes held in Inbox.' : ''), 4000);
      }
      if (navigator.clipboard && navigator.clipboard.readText && window.isSecureContext) navigator.clipboard.readText().then(take, function () { toast('Allow paste, then tap again'); });
      else toast('Paste is blocked in this browser. Use Export backup and Import backup instead.', 5000);
    },
    'seen-update': function () { S.settings.seenUpdate = 2; save(); render(); },
    'pair-start': function () { if (S.settings.dataMode === 'github' && Store.token()) { sync(true); } pairStart(); },
    'pair-join-open': function () { ui.pairJoin = true; render(); var t = document.getElementById('pair-in'); if (t) t.focus(); },
    'pair-cancel': function () { ui.pairJoin = false; render(); },
    'pair-join': function () { pairJoin(document.getElementById('pair-in').value); },
    'pair-now': function () { pairSync(false).catch(function () {}); },
    'pair-show': function () { ui.pairShow = !ui.pairShow; if (ui.pairShow) ui.recCheck = false; render(); },
    'pair-copy': function () { copy(pairStore()); },
    'pair-share': function () { var c = pairStore(); if (navigator.share) navigator.share({ title: 'polaris sync code', text: c }).catch(function () {}); else copy(c); },
    'rec-open': function () { ui.recCheck = true; ui.pairShow = false; render(); var t = document.getElementById('rec-in'); if (t) t.focus(); },
    'rec-cancel': function () { ui.recCheck = false; render(); },
    'rec-check': function () { checkRecovery(); },
    'pair-off': function () { confirmBox('Turn off sync on this device?', 'Everything stays on this device. Your other devices keep syncing with each other.', 'Turn off', pairOff); },
    'harvest-hide': function () { S.settings.harvestHidden = true; save(); render(); },
    'copy-catchup': function () { copy(catchupPrompt()); },
    'copy-front': function (v) { copy(frontDoor(v)); },
    'add-topic': function () { modal('<h2>New topic</h2><label for="nt">Name</label><input type="text" id="nt" placeholder="Kitchen remodel"><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn ghost" data-act="close">Cancel</button><button class="btn primary" data-act="form-save">Add</button></div>'); pending = function () { var n = document.getElementById('nt').value.trim(); if (!n) return false; if (topicByName(n)) { toast('You already have that topic'); return false; } S.topics.push(C.emptyTopic(n)); return true; }; },
    'topic-rename': function () { var t = topicById(route.arg); if (t.locked) return toast('This topic is locked'); modal('<h2>Rename topic</h2><input type="text" id="nt" value="' + esc(t.name) + '"><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn ghost" data-act="close">Cancel</button><button class="btn primary" data-act="form-save">Save</button></div>'); pending = function () { var n = document.getElementById('nt').value.trim(); if (!n) return false; t.name = n; touch(t); return true; }; },
    'topic-md': function () { copy(C.topicMarkdown(topicById(route.arg))); },
    tab: function (v) { ui.topicTab = v; ui.tabPicked = true; render(); },
    'step-toggle': function (v) { var t = topicById(route.arg), h = findLine(t, v); if (!h) return; tracked(h.x, h.list, t, function () { h.x.status = h.x.status === 'done' ? 'next' : 'done'; if (h.x.status === 'done') h.x.doneOn = C.today(); touch(h.x); }); touch(t); save(); render(); },
    'apply-all': function () { var n = applyAll(S.inbox.filter(function (i) { return i.status === ui.inboxFilter; }), { ask: true }), h = ui.heldNew.n; render(); saved(n + ' applied' + (h ? '. ' + h + ' held for new topics: tap Make this topic' : '')); },
    'add-line': function (v) { var t = topicById(route.arg); form('Add to ' + t.name, v, v === 'questions' ? { status: 'open' } : null, function (o) { var x = newItem(o); if (v === 'questions') x.status = 'open'; if (v === 'conflicts') x.status = 'open'; if (v === 'decisions' && x.who === 'assistant') S.log.push(newItem({ type: 'call', text: x.text, fix: '', said: x.said, status: 'open' })); t[v].push(x); touch(t); if (t.status === 'not started') t.status = 'partly'; }); },
    'edit-line': function (v) { var t = topicById(route.arg), h = findLine(t, v); if (!h || h.x.locked) return; form('Edit', h.list, h.x, function (o) { tracked(h.x, h.list, t, function () { Object.assign(h.x, o); touch(h.x); }); touch(t); }); },
    supersede: function (v) { var t = topicById(route.arg), h = findLine(t, v); tracked(h.x, h.list, t, function () { h.x.superseded = true; touch(h.x); }); touch(t); save(); render(); saved('Marked superseded. It stays in the record.'); },
    'lock-line': function (v) { var t = topicById(route.arg), h = findLine(t, v); tracked(h.x, h.list, t, function () { h.x.locked = !h.x.locked; touch(h.x); }); save(); render(); },
    'archive-line': function (v) { var t = topicById(route.arg), h = findLine(t, v); confirmBox('Archive this line?', 'It leaves the record view but stays in your data and exports. Nothing is deleted.', 'Archive', function () { tracked(h.x, h.list, t, function () { h.x.archived = true; touch(h.x); }); touch(t); save(); render(); }); },
    answer: function (v) { var t = topicById(route.arg), h = findLine(t, v); modal('<h2>Answer</h2><p class="dim">' + esc(h.x.text) + '</p><textarea id="ans"></textarea><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn ghost" data-act="close">Cancel</button><button class="btn primary" data-act="form-save">Save</button></div>'); pending = function () { var a = document.getElementById('ans').value.trim(); if (!a) return false; tracked(h.x, h.list, t, function () { h.x.answer = a; h.x.status = 'answered'; h.x.answered = C.today(); touch(h.x); }); return true; }; },
    settle: function (v) { var t = topicById(route.arg), h = findLine(t, v); modal('<h2>Settle conflict</h2><p class="small dim">Pick which version stands. The record keeps both.</p><label class="check"><input type="radio" name="sv" value="first" checked><span>' + esc(h.x.text) + '</span></label><label class="check"><input type="radio" name="sv" value="other"><span>' + esc(h.x.other || '(the other version)') + '</span></label><label class="check"><input type="radio" name="sv" value="superseded"><span>Superseded: both are out of date</span></label><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn ghost" data-act="close">Cancel</button><button class="btn primary" data-act="form-save">Settle</button></div>'); pending = function () { var c = document.querySelector('input[name=sv]:checked').value; tracked(h.x, h.list, t, function () { h.x.status = 'settled'; h.x.resolution = c; h.x.answer = c === 'first' ? 'Stands: ' + h.x.text : c === 'other' ? 'Stands: ' + h.x.other : 'Both superseded'; touch(h.x); }); return true; }; },
    'topic-status': null,
    parse: function () { var t = document.getElementById('cap-text').value, ch = document.getElementById('cap-chat').value.trim(); ui.capture = { text: t, chat: ch, result: C.parseHandoff(t, { chat: ch }) }; render(); },
    'cap-add': function () { var r = ui.capture.result; qCaptures(r.items, 'capture'); r.items.forEach(function (i) { S.inbox.push(i); }); save(); if (!Store.ok) { render(); return; } ui.capture = null; ui.inboxFilter = 'proposed'; toast(r.items.length + ' added to your Inbox'); go('inbox'); },
    'inbox-manual': function () { form('New Inbox item', 'inbox', { kind: 'fact' }, function (o) { var ni = newItem(Object.assign(o, { status: 'proposed' })); S.inbox.push(ni); qCaptures([ni], 'manual'); }); },
    'inbox-filter': function (v) { ui.inboxFilter = v; render(); },
    apply: function (v) { var i = S.inbox.filter(function (x) { return x.id === v; })[0], sel = document.querySelector('select[data-v="' + v + '"]'); var r = applyInbox(i, sel ? sel.value : ''); if (r === true) { save(); render(); saved('Applied'); } else if (r === 'asked') { shell(); } else if (r === 'held') { save(); render(); toast('Held. Topic ' + i.topic + ' does not exist yet. Tap Make this topic, or pick another.', 5000); } },
    'make-topic': function (v) { var i = S.inbox.filter(function (x) { return x.id === v; })[0]; if (!i || !needsNewTopic(i)) return; var r = applyInbox(i, '', { make: true }); save(); render(); if (r === 'asked') shell(); else saved('Made topic ' + i.topic + ' and applied'); },
    hold: function (v) { var i = S.inbox.filter(function (x) { return x.id === v; })[0]; i.status = 'held'; touch(i); save(); render(); },
    reject: function (v) { var i = S.inbox.filter(function (x) { return x.id === v; })[0]; i.status = 'rejected'; touch(i); save(); render(); saved('Rejected. Kept under Rejected.'); },
    'add-wait': function () { form('Waiting on you', 'waiting', null, function (o) { S.waiting.push(newItem(o)); }); },
    'archive-wait': function (v) { var w = S.waiting.filter(function (x) { return x.id === v; })[0]; confirmBox('Archive this card?', 'It is kept in your data and exports.', 'Archive', function () { tracked(w, 'waiting', w.topic ? topicById(w.topic) : null, function () { w.archived = true; touch(w); }); save(); render(); }); },
    'add-asset': function () { form('Add to the Vault', 'vault', null, function (o) { o.status = 'unreviewed'; S.vault.push(newItem(o)); }); },
    'asset-status': function (v) { var a = S.vault.filter(function (x) { return x.id === v; })[0]; tracked(a, 'vault', a.topic ? topicById(a.topic) : null, function () { a.status = a.status === 'approved' ? 'unreviewed' : 'approved'; touch(a); }); save(); render(); },
    'archive-asset': function (v) { var a = S.vault.filter(function (x) { return x.id === v; })[0]; confirmBox('Archive this entry?', 'It is kept in your data and exports.', 'Archive', function () { tracked(a, 'vault', a.topic ? topicById(a.topic) : null, function () { a.archived = true; touch(a); }); save(); render(); }); },
    'vault-filter': function (v) { ui.vaultFilter = v; render(); },
    'add-log': function () { form('Add to the Log', 'log', null, function (o) { o.status = 'open'; S.log.push(newItem(o)); }); },
    'log-done': function (v) { var l = S.log.filter(function (x) { return x.id === v; })[0]; tracked(l, 'log', null, function () { l.status = l.status === 'done' ? 'open' : 'done'; touch(l); }); save(); render(); },
    'log-filter': function (v) { ui.logFilter = v; render(); },
    'review-done': function () { S.reviews.push({ id: C.uid(), at: C.now(), note: document.getElementById('rv-note').value.trim(), updated: C.now() }); save(); if (!Store.ok) return; toast('Review logged'); go('home'); },
    'recap-done': function () { S.reviews.push({ id: C.uid(), at: C.now(), note: '', updated: C.now() }); save(); render(); saved('Marked reviewed'); },
    'copy-jump': function () { copy(jumpGeneral() ? generalPrompt() : jumpstartPrompt()); },
    'js-where': function (v) { var el = document.getElementById('js-text'); if (el) ui.jsText = el.value; ui.jsWhere = v; render(); },
    'js-save': function () {
      var txt = document.getElementById('js-text').value, r = C.parseHandoff(txt, { chat: 'jumpstart', topic: jumpTopic() });
      if (!r.items.length) { ui.jsText = txt; toast('No POLARIS block found. Copy the whole reply, including the line POLARIS v1.', 5000); return; }
      r.items.forEach(function (i) { if (!i.topic) i.topic = jumpTopic() || 'General'; S.inbox.push(i); }); qCaptures(r.items, 'jumpstart');
      applyAll(r.items, { make: true }); S.settings.setupDone = true; if (!S.settings.setupAt) S.settings.setupAt = C.now(); save(); if (!Store.ok) { ui.jsText = txt; render(); return; } ui.jsText = ''; ui.setupStep = 2; render(); window.scrollTo(0, 0);
    },
    'setup-later': function () { ui.setupStep = 0; go('home'); },
    'setup-finish': function (v, el) { S.settings.setupDone = true; if (!S.settings.setupAt) S.settings.setupAt = C.now(); ui.setupStep = 0; save(); go(el.getAttribute('href').slice(1)); },
    'setup-back': function () { ui.setupStep = Math.max(0, (ui.setupStep || 0) - 1); render(); },
    'setup-next': function () {
      var s = ui.setupStep || 0;
      if (s === 0) { var ne = document.getElementById('su-name'); if (ne) S.profile.name = ne.value.trim().slice(0, 40); if (jumpTopic() || jumpGeneral()) { if (jumpTopic()) ensureTopic(jumpTopic()); save(); ui.setupStep = 1; render(); window.scrollTo(0, 0); return; } }
      if (s === 1) { [].forEach.call(document.querySelectorAll('input[name=tpl]:checked:not(:disabled)'), function (c) { ensureTopic(c.value); }); document.getElementById('su-custom').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean).forEach(ensureTopic); if (!S.topics.length) { toast('Pick at least one topic'); return; } }
      if (s === 2) { S.settings.dataMode = (document.querySelector('input[name=dm]:checked') || {}).value || 'device'; }
      if (s === 3) { [].forEach.call(document.querySelectorAll('[data-rule]'), function (c) { S.settings.rules.forEach(function (r) { if (r.id === c.getAttribute('data-rule')) r.on = c.checked; }); }); }
      save();
      if (s >= 4) { S.settings.setupDone = true; if (!S.settings.setupAt) S.settings.setupAt = C.now(); save(); ui.setupStep = 0; go(S.settings.dataMode === 'github' && !Store.token() ? 'settings' : 'home'); saved(S.settings.dataMode === 'github' ? 'Add your repo and token to finish' : 'You are set'); return; }
      ui.setupStep = s + 1; render(); window.scrollTo(0, 0);
    },
    look: function (v) { if (!(lookList() || {})[v]) return; try { localStorage.setItem(LOOK_KEY, v); } catch (e) {} applyLook(v); render(); },
    mode: function (v) { S.settings.dataMode = v; save(); render(); },
    'gh-save-sync': function () {
      var g = S.settings.gh; g.owner = document.getElementById('gh-owner').value.trim(); g.repo = document.getElementById('gh-repo').value.trim(); g.branch = document.getElementById('gh-branch').value.trim() || 'main'; g.path = document.getElementById('gh-path').value.trim() || 'polaris.json';
      var t = document.getElementById('gh-token').value.trim(); if (t) Store.token(t); save(); sync();
    },
    'gh-forget': function () { confirmBox('Forget the token?', 'It is removed from this device. Your repo and your record are untouched.', 'Forget it', function () { Store.token(null); render(); toast('Token removed from this device'); }); },
    'feed-save': function () {
      var c = feedCfg(), slug = document.getElementById('fd-repo').value.trim() || 'argorodrigo/polaris-personal', path = document.getElementById('fd-path').value.trim() || 'feed/polaris-feed.json';
      if (slug !== c.slug || path !== c.path) c.etag = '';  // a different file: ask for it fresh
      c.slug = slug; c.path = path; putFeedCfg(c);
      var t = document.getElementById('fd-token').value.trim(); if (t) { feedToken(t); c = feedCfg(); c.etag = ''; putFeedCfg(c); }
      if (!feedToken()) return toast('Paste the read-only token first');
      render(); toast('Token saved on this device. Pulling the feed...', 3000);  // redraw so the card shows "saved on this device"
      feedPull(true);
    },
    'feed-pull': function () { feedPull(true); },
    'feed-apply': function () { var c = feedCfg(); if (!c.held) return; confirmBox('Retire ' + c.held.n + ' old feed lines?', 'The feed replaced them with new lines under new ids. Lines you added by hand are never removed, and what you ticked, pinned or edited moves to the new line. This runs in one step.', 'Apply', function () { var o = feedCfg(); o.etag = ''; putFeedCfg(o); feedPull(true, true); }); },
    'feed-forget': function () { confirmBox('Forget the feed token?', 'It is removed from this device. Your repo and your record are untouched.', 'Forget it', function () { feedToken(null); var c = feedCfg(); c.etag = ''; putFeedCfg(c); render(); toast('Feed token removed from this device'); }); },
    'export-json': function () { S.meta.lastBackup = C.now(); save(); download('polaris-backup-' + new Date().toISOString().slice(0, 10) + '.json', [JSON.stringify(S, null, 2)], 'application/json'); },
    'export-md': function () { S.meta.lastBackup = C.now(); save(); download('polaris-' + new Date().toISOString().slice(0, 10) + '.zip', C.zip(C.bundle(S)), 'application/zip'); },
    'save-name': function () { S.profile.name = document.getElementById('st-name').value.trim().slice(0, 40); save(); render(); saved('Saved'); },
    rule: function (v, el) { S.settings.rules.forEach(function (r) { if (r.id === v) r.on = el.checked; }); save(); },
    'art-clear': function () { S.settings.planetArt = ''; S.settings.residentArt = ''; save(); render(); },
    reset: function () { confirmBox('Erase everything on this device?', 'This removes your whole polaris from this browser, including the GitHub tokens and the sync code. Export a backup first if you might want it. Your GitHub repo and your other synced devices are not touched.', 'Erase', function () { confirmBox('Last check', 'There is no undo.', 'Yes, erase it', function () { eraseDevice(); go('home'); }, true); }, true); }
  };
  function onClick(e) {
    var el = e.target.closest('[data-act]'); if (!el) { if (e.target.id === 'scrim') ACT.close(); return; }
    var a = el.getAttribute('data-act'); if (!ACT[a] || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && el.type === 'checkbox')) return;
    e.preventDefault(); ACT[a](el.getAttribute('data-v'), el);
  }
  function onChange(e) {
    var el = e.target, a = el.getAttribute('data-act');
    if (a === 'topic-status') { var t = topicById(route.arg); t.status = el.value; touch(t); save(); saved('Status: ' + el.value); }
    if (a === 'toggle-wait') { var w = S.waiting.filter(function (x) { return x.id === el.getAttribute('data-v'); })[0]; tracked(w, 'waiting', w.topic ? topicById(w.topic) : null, function () { w.done = el.checked; w.doneOn = el.checked ? C.today() : ''; touch(w); }); save(); render(); }
    if (a === 'rule') ACT.rule(el.getAttribute('data-v'), el);
    if (el.id === 'imp' && el.files[0]) readFile(el.files[0], 'text', function (txt) {
      var j; try { j = JSON.parse(txt); } catch (x) { return toast('That file is not JSON'); }
      var errs = C.validate(j); if (errs.length) return toast(errs[0]);
      var m = mergeIncoming(j, ''); save(); render(); saved('Imported and merged' + (m.clashes ? '. ' + m.clashes + ' clashes held in Inbox.' : ''));
    });
    if ((el.id === 'art-planet' || el.id === 'art-res') && el.files[0]) {
      if (el.files[0].size > 1048576) return toast('Pick an image under 1 MB');
      readFile(el.files[0], 'url', function (u) { if (!/^data:image\//.test(u)) return toast('That is not an image'); S.settings[el.id === 'art-planet' ? 'planetArt' : 'residentArt'] = u; save(); render(); saved('Art saved on this device'); });
    }
  }
  function readFile(f, as, cb) { var r = new FileReader(); r.onload = function () { cb(r.result); }; if (as === 'url') r.readAsDataURL(f); else r.readAsText(f); }

  // ---------- router ----------
  function go(n) { if (location.hash === '#' + n) render(); else location.hash = n; }
  function parseRoute() { var h = (location.hash || '#home').slice(1).split('/'); route = { name: V[h[0]] ? h[0] : 'home', arg: decodeURIComponent(h[1] || '') }; }
  function render() {
    if (Store.unreadable) return;  // the unreadable screen stays until Try again works
    parseRoute(); if (route.name !== 'topic') ui.topicTab = ui.topicTab || 'start';
    $app.innerHTML = V[route.name]();
    document.body.classList.toggle('bare', route.name === 'setup' && !(ui.setupStep || 0));
    document.body.classList.toggle('focus', route.name === 'setup' && (ui.setupStep || 0) > 0);
    shell();
    if (route.name === 'settings') Store.estimate().then(function () { var q = document.getElementById('quota-line'); if (q && route.name === 'settings') { q.textContent = quotaText(Math.round(Store.size() / 1024)); var i = q.nextElementSibling && q.nextElementSibling.querySelector('i'); if (i && Store.quota) i.style.width = Math.min(100, Math.max(Store.size() ? 1 : 0, Math.round(Store.size() / Store.quota * 100))) + '%'; } });
    document.title = (route.name === 'home' ? '' : route.name[0].toUpperCase() + route.name.slice(1) + ' · ') + 'polaris by Gugui';
  }
  var lastRoute = '';
  window.addEventListener('hashchange', function () { var r = location.hash; if (r.indexOf('#topic/') === 0 && lastRoute !== r) ui.topicTab = 'start'; ui.tabPicked = false; lastRoute = r; closeModal(); render(); window.scrollTo(0, 0); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') ACT.close(); });

  // ---------- starfield ----------
  var starsOn = false;
  function stars() {
    var c = document.getElementById('stars'); if (starsOn || !c || !c.getContext) return; starsOn = true;
    var x = c.getContext('2d'), still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches, pts = [], dpr = Math.min(2, window.devicePixelRatio || 1);
    function size() { c.width = innerWidth * dpr; c.height = innerHeight * dpr; pts = []; var n = Math.round(innerWidth * innerHeight / 5200); for (var i = 0; i < n; i++) pts.push([Math.random() * c.width, Math.random() * c.height, Math.random() * 1.2 + .2, Math.random() * 6.28, Math.random() * .8 + .2]); draw(0); }
    function draw(t) { x.clearRect(0, 0, c.width, c.height); pts.forEach(function (p) { var a = still ? p[4] : p[4] * (.55 + .45 * Math.sin(t / 1400 + p[3])); x.fillStyle = 'rgba(' + (window.__starRGB || '225,215,255') + ',' + a.toFixed(3) + ')'; x.beginPath(); x.arc(p[0], p[1], p[2] * dpr, 0, 6.283); x.fill(); }); }
    size(); window.addEventListener('resize', size);
    if (!still) { var last = 0; (function loop(t) { if (t - last > 120 && !document.hidden) { draw(t); last = t; } requestAnimationFrame(loop); })(0); }
  }

  // ---------- service worker (only when served from a real site) ----------
  function sw() {
    if (!('serviceWorker' in navigator) || !/^https:|^http:\/\/localhost/.test(location.href) || window.Capacitor || window.self !== window.top) return;
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      reg.addEventListener('updatefound', function () { var n = reg.installing; n && n.addEventListener('statechange', function () { if (n.state === 'installed' && navigator.serviceWorker.controller) { var d = document.createElement('div'); d.innerHTML = 'A new version is ready. <a href="#" id="upd">Reload</a>'; document.getElementById('toast').appendChild(d); document.getElementById('upd').onclick = function (e) { e.preventDefault(); n.postMessage('skip'); location.reload(); }; } }); });
    }).catch(function () {});
  }

  // ---------- boot ----------
  document.addEventListener('DOMContentLoaded', function () {
    $app = document.getElementById('app');
    Store.init().then(function () {
      S = Store.load();
      if (Store.unreadable) { S = C.emptyState(); unreadable(); return; }  // saved data is there but unreadable: not a first launch
      start();
    });
  });
  // The saved record exists but could not be read. Show that plainly, offer the raw copy, never write over it.
  function unreadable() {
    $app.innerHTML = '<div class="wrap" style="max-width:640px"><div class="card" id="unreadable"><h2 style="margin-top:0">polaris could not read your saved data on this device</h2><p class="dim">Your data has not been changed or replaced. Export the raw copy to keep it safe, then try again. If it keeps happening, close other polaris tabs and reopen polaris.</p><div class="row"><button class="btn primary" id="raw-export">Export raw</button><button class="btn" id="raw-retry">Try again</button></div></div></div>';
    document.getElementById('nav').innerHTML = ''; document.getElementById('side').innerHTML = ''; stars();
    document.getElementById('raw-export').onclick = function () {
      var raw = Store.raw();
      if (raw == null) return toast('This browser is not letting polaris read its storage right now. Try again in a moment.', 5000);
      download('polaris-raw-' + new Date().toISOString().slice(0, 10) + '.txt', [raw], 'text/plain');
    };
    document.getElementById('raw-retry').onclick = function () {
      Store.init().then(function () {
        var s = Store.load();
        if (Store.unreadable) return toast('Still could not read it. Your data is untouched.', 4000);
        S = s; start();
      });
    };
  }
  function start() {
    if (!S) { S = C.emptyState(); var P = window.POLARIS_PRESET || {}, m = (location.hash || '').match(/^#name-([A-Za-z\u00C0-\u024F' -]{1,30})$/); if (P.name) S.profile.name = P.name; else if (m) { S.profile.name = decodeURIComponent(m[1]); location.hash = 'setup'; } if (S.profile.name) Store.save(S); }
    if (!Store.ok) toast('This browser blocks storage. Your work will not be kept. Export often.', 6000);
    else if (Store.noIdb) toast('This browser is not letting polaris use its main storage. See the note on Home.', 8000);
    Store.persist(); if (lookList()) applyLook(lookNow());
    document.body.addEventListener('click', onClick);
    document.body.addEventListener('change', onChange);
    if (!S.settings.setupDone && !S.topics.length && (!location.hash || location.hash === '#home')) location.hash = 'setup';
    render(); stars(); sw();
    if (canAuto()) setTimeout(function () { sync(true); }, 800);
    document.addEventListener('visibilitychange', function () { if (!document.hidden && canAuto()) sync(true); });
    var lastBusy = Date.now(); ['click', 'keydown', 'touchstart'].forEach(function (e) { document.addEventListener(e, function () { lastBusy = Date.now(); }, { passive: true }); });
    var lastPoll = 0; setInterval(function () { if (document.hidden || !canAuto()) return; var idle = Date.now() - lastBusy > 300000; if (idle && Date.now() - lastPoll < 120000) return; lastPoll = Date.now(); sync(true); }, 30000);
    window.addEventListener('online', function () { if (canAuto()) sync(true); });
    // the repo feed: on open, then every 30 minutes while the app is open (pull only)
    if (feedToken()) setTimeout(function () { feedPull(false); }, 1500);
    setInterval(function () { if (feedToken()) feedPull(false); }, FEED_EVERY);
    // drops: try on open, when back online, when the app comes forward, and on a quiet timer; the chip's age refreshes each minute
    setTimeout(function () { dropKick(false); }, 2000);
    window.addEventListener('online', function () { dropKick(false); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) dropKick(false); });
    setInterval(function () { if (!document.hidden) dropKick(false); }, 60000);
    setInterval(function () { if (!document.hidden) paintAlerts(); }, 60000);
  }
  // size of what device sync would carry, against the cap the server holds (4 MiB)
  function payloadSize() { var v = syncView(S); return pack(v).then(function (b) { return { full: JSON.stringify(S).length, view: JSON.stringify(v).length, packed: b.length, cap: 4 * 1024 * 1024 }; }); }
  window.__polaris = { state: function () { return S; }, version: VERSION, payload: payloadSize, syncView: function () { return syncView(S); },
    t: { seal: function (code, rev, obj) { return readCode(code).then(derive).then(function (v) { return seal(v, rev, obj).then(function (box) { return { box: box, id: v.id, token: v.token }; }); }); },
         rawHead: function (code, rev, box) { return readCode(code).then(derive).then(function (v) { return crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(box.iv), additionalData: enc.encode('pv1:' + v.id + ':' + rev) }, v.key, unb64u(box.ct)); }).then(function (pt) { var b = new Uint8Array(pt); return b[0] === 80 && b[1] === 90 ? 'PZ' : String.fromCharCode(b[0], b[1]); }); },
         unseal: function (code, rev, box) { return readCode(code).then(derive).then(function (v) { return unseal(v, rev, box); }); } }, flush: function () { return Store.flush(); }, backend: function () { return Store.backend; } };
})();
