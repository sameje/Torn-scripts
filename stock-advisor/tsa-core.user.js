// ==UserScript==
// @name         Torn Stock Advisor Core
// @namespace    torn-stock-advisor
// @version      1.0.0
// @description  Stock buy and sell signals from the official Torn API. Advisory only, never trades.
// @match        https://www.torn.com/page.php?sid=stocks*
// @grant        GM_xmlhttpRequest
// @connect      api.torn.com
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/sameje/torn-scripts/main/stock-advisor/tsa-core.user.js
// @updateURL    https://raw.githubusercontent.com/sameje/torn-scripts/main/stock-advisor/tsa-core.user.js
// ==/UserScript==

// Only talks to api.torn.com. Never clicks or trades. Data and key stay in this browser.
(function () {
  'use strict';
  var API = 'https://api.torn.com/v2';
  var MIN = 60000, HOUR = 3600000, DAY = 86400000;
  var STEP = 5 * MIN, KEEP = 14 * DAY;
  var KEY_RE = /^[A-Za-z0-9]{16}$/;
  var STOP = [2, 10, 13, 18];

  function get(k, d) {
    try { var v = localStorage.getItem('tsac:' + k); return v == null ? d : JSON.parse(v); }
    catch (e) { return d; }
  }
  function put(k, v) {
    try { localStorage.setItem('tsac:' + k, JSON.stringify(v)); }
    catch (e) { console.warn('[TSA] storage', e); }
  }
  function log() {
    var a = ['[TSA]'].concat([].slice.call(arguments));
    console.warn.apply(console, a);
  }

  // ---- API with Torn's error rules ----
  function state() {
    var s = get('state', {});
    return { halted: s.halted || null, pause: s.pause || 0 };
  }
  function api(path, ok) {
    var key = get('key', '');
    var st = state();
    if (!KEY_RE.test(key)) return Promise.reject(new Error('No valid API key'));
    if (st.halted) return Promise.reject(new Error('Stopped: ' + st.halted));
    if (Date.now() < st.pause) return Promise.reject(new Error('Rate limited, paused'));
    var url = API + path + (path.indexOf('?') > -1 ? '&' : '?') +
      'key=' + key + '&comment=StockAdvisor';
    return fetch(url, { cache: 'no-store' }).then(function (r) { return r.text(); })
      .then(function (txt) {
        var j;
        try { j = JSON.parse(txt); } catch (e) { log('bad JSON', path); throw new Error('Bad response'); }
        if (j && j.error) {
          var c = Number(j.error.code), m = j.error.error;
          log('API error', c, m, path);
          if (STOP.indexOf(c) > -1) put('state', { halted: 'error ' + c + ': ' + m });
          if (c === 5) put('state', { pause: (Math.floor(Date.now() / MIN) + 1) * MIN + 1000 });
          throw new Error('API error ' + c + ': ' + m);
        }
        if (!j || (ok && !ok(j))) { log('unexpected shape', path); throw new Error('Unexpected response'); }
        return j;
      });
  }

  // ---- history ----
  function addMany(map) {
    var h = get('hist', {}), now = Date.now();
    Object.keys(map).forEach(function (id) {
      var slot = {};
      (h[id] || []).concat(map[id]).forEach(function (p) {
        if (now - p[0] <= KEEP) slot[Math.floor(p[0] / STEP)] = p;
      });
      h[id] = Object.keys(slot).sort(function (a, b) { return a - b; })
        .map(function (k) { return slot[k]; });
    });
    put('hist', h);
  }
  function addPoints(id, pts) { var m = {}; m[id] = pts; addMany(m); }
  var filling = false;
  function backfill(ids) {
    if (filling) return;
    filling = true;
    var jobs = [];
    ids.forEach(function (id) { jobs.push([id, 'week'], [id, 'day']); });
    var i = 0;
    (function next() {
      if (i >= jobs.length) { filling = false; put('filled', Date.now()); draw(); return; }
      var job = jobs[i];
      status('Loading history ' + (i + 1) + '/' + jobs.length);
      api('/torn/' + job[0] + '/stocks?cat=' + job[1], function (j) {
        return j.stocks && j.stocks.chart && Array.isArray(j.stocks.chart.history);
      }).then(function (j) {
        addPoints(job[0], j.stocks.chart.history.map(function (x) {
          return [x.timestamp * 1000, Number(x.price)];
        }));
        i++;
        setTimeout(next, 1500);
      }).catch(function (e) {
        if (/paused/.test(e.message) || /error 5/.test(e.message)) { setTimeout(next, 15000); return; }
        if (state().halted) { filling = false; draw(); return; }
        i++;
        setTimeout(next, 1500);
      });
    })();
  }

  // ---- indicators ----
  function grid(s, now, step, span) {
    var out = [], j = 0, last = null;
    if (!s.length) return out;
    for (var t = Math.max(s[0][0], now - span); t <= now; t += step) {
      while (j < s.length && s[j][0] <= t) last = s[j++][1];
      if (last != null) out.push(last);
    }
    return out;
  }
  function ema(v, n) {
    if (v.length < n) return null;
    var k = 2 / (n + 1), e = 0, i;
    for (i = 0; i < n; i++) e += v[i] / n;
    for (i = n; i < v.length; i++) e = v[i] * k + e * (1 - k);
    return e;
  }
  function rsi(v, n) {
    if (v.length <= n) return null;
    var g = 0, l = 0;
    for (var i = v.length - n; i < v.length; i++) {
      var d = v[i] - v[i - 1];
      if (d > 0) g += d; else l -= d;
    }
    return g + l === 0 ? 50 : 100 * g / (g + l);
  }
  function stats(v) {
    var m = 0, sd = 0, i;
    for (i = 0; i < v.length; i++) m += v[i] / v.length;
    for (i = 0; i < v.length; i++) sd += (v[i] - m) * (v[i] - m) / v.length;
    return { m: m, sd: Math.sqrt(sd) };
  }
  function cl(x) { return Math.max(-1, Math.min(1, x)); }
  function analyse(s, price, now) {
    var g5 = grid(s, now, STEP, DAY).concat(price);
    var gh = grid(s, now, HOUR, 7 * DAY).concat(price);
    var score = 0, w = 0, why = [], out = {};
    var f = ema(g5, 12), sl = ema(g5, 48);
    if (f && sl) {
      var t = (f - sl) / sl * 100;
      score += cl(t / 1.5) * 30; w += 30;
      if (t > 0.5) why.push('uptrend');
      if (t < -0.5) why.push('downtrend');
    }
    var r = rsi(g5, 14);
    if (r != null) {
      out.rsi = r; score += (50 - r) / 50 * 20; w += 20;
      if (r < 30) why.push('oversold');
      if (r > 70) why.push('overbought');
    }
    if (gh.length >= 20) {
      var b = stats(gh.slice(-20)), up = b.m + 2 * b.sd, lo = b.m - 2 * b.sd;
      if (up > lo) {
        var pos = (price - lo) / (up - lo);
        score += cl((0.5 - pos) * 2) * 25; w += 25;
        if (pos < 0.1) why.push('bottom band');
        if (pos > 0.9) why.push('top band');
      }
    }
    if (gh.length >= 12) {
      var a = stats(gh);
      out.lo = Math.min.apply(null, gh); out.hi = Math.max.apply(null, gh);
      if (a.sd > 0) { score += cl(-(price - a.m) / a.sd / 2) * 25; w += 25; }
    }
    var p24 = null;
    for (var i = s.length - 1; i >= 0; i--) if (now - s[i][0] >= DAY) { p24 = s[i][1]; break; }
    out.ch = p24 ? (price - p24) / p24 * 100 : null;
    out.score = w >= 50 ? Math.round(score / w * 100) : null;
    var sc = out.score;
    out.sig = sc == null ? 'wait' : sc >= 40 ? 'STRONG BUY' : sc >= 15 ? 'Buy' :
      sc <= -40 ? 'STRONG SELL' : sc <= -15 ? 'Sell' : 'Hold';
    out.why = why.join(', ');
    return out;
  }

  // ---- data poll ----
  function poll(force) {
    var now = Date.now();
    if (!KEY_RE.test(get('key', '')) || state().halted) { draw(); return; }
    if (!force && now - get('last', 0) < MIN - 2000) { draw(); return; }
    put('last', now);
    api('/torn/stocks', function (j) { return Array.isArray(j.stocks) && j.stocks.length > 0; })
      .then(function (m) {
        var mk = {}, pts = {};
        m.stocks.forEach(function (x) {
          mk[x.id] = { id: x.id, sym: x.acronym, name: x.name, price: Number(x.market.price) };
          pts[x.id] = [[now, Number(x.market.price)]];
        });
        addMany(pts);
        put('market', mk);
        put('err', '');
        var h = get('hist', {});
        var gap = Object.keys(mk).some(function (id) {
          var a = h[id] || [];
          return a.length < 30 || now - a[0][0] < 2 * DAY;
        });
        if (gap || now - get('filled', 0) > 6 * HOUR) backfill(Object.keys(mk));
        return api('/user/stocks', function (j) { return Array.isArray(j.stocks); });
      })
      .then(function (u) {
        var mine = {};
        u.stocks.forEach(function (x) {
          var c = 0, n = 0;
          (x.transactions || []).forEach(function (t) { c += t.shares * t.price; n += t.shares; });
          mine[x.id] = { shares: x.shares, avg: n ? c / n : null };
        });
        put('mine', mine);
      })
      .catch(function (e) { put('err', e.message); })
      .then(draw);
  }

  // ---- UI ----
  var root, msg;
  function status(t) { if (msg) msg.textContent = t; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function n2(x, d) { return x == null || isNaN(x) ? '-' : Number(x).toFixed(d == null ? 2 : d); }
  function col(x) { return x == null ? '#888' : x > 0 ? '#5fd36b' : x < 0 ? '#ff6b6b' : '#ccc'; }

  var TOS = '<div style="line-height:1.5">' +
    '<b>Terms</b>: reads stock prices, chart history and your own stocks from api.torn.com only. ' +
    'Never trades, never contacts other sites.<br>' +
    'Data storage: only locally | Data sharing: nobody | ' +
    'Purpose: personal gain (stock suggestions for you) | ' +
    'Key storage: stored locally, used only for API polling, not shared | ' +
    'Key access: Limited (torn stocks, user stocks)</div>' +
    '<p><input id="tsac-key" type="password" placeholder="API key" ' +
    'style="background:#111;color:#ddd;border:1px solid #555;padding:6px">' +
    ' <button id="tsac-ok" style="padding:6px 10px">Accept and save</button></p>';

  function draw() {
    if (!root) return;
    var body = root.querySelector('#tsac-body');
    var st = state();
    if (!KEY_RE.test(get('key', '')) || st.halted) {
      body.innerHTML = (st.halted ? '<p style="color:#ff6b6b">Requests stopped: ' + esc(st.halted) +
        '. Fix the key in Torn, then save it again.</p>' : '') + TOS;
      body.querySelector('#tsac-ok').onclick = function () {
        var v = body.querySelector('#tsac-key').value.trim();
        if (!KEY_RE.test(v)) { status('Key must be 16 letters/numbers'); return; }
        put('key', v); put('state', {}); poll(true);
      };
      return;
    }
    var mk = get('market', {}), mine = get('mine', {}), h = get('hist', {}), now = Date.now();
    var rows = Object.keys(mk).map(function (id) {
      var s = mk[id], a = analyse(h[id] || [], s.price, now), p = mine[id], pl = null;
      if (p && p.avg) pl = (s.price - p.avg) / p.avg * 100;
      var note = a.why;
      if (pl != null && pl >= 10 && a.score != null && a.score <= 0) note = 'Take profit? ' + note;
      if (pl != null && pl <= -8 && a.score != null && a.score < -15) note = 'Stop-loss zone. ' + note;
      return { s: s, a: a, p: p, pl: pl, note: note };
    });
    rows.sort(function (x, y) { return (y.a.score == null ? -999 : y.a.score) - (x.a.score == null ? -999 : x.a.score); });
    var td = 'style="padding:4px 6px;border-bottom:1px solid #333;text-align:right"';
    var tl = 'style="padding:4px 6px;border-bottom:1px solid #333;text-align:left"';
    var html = '<table style="width:100%;border-collapse:collapse;font-size:12px"><tr style="color:#aaa">' +
      '<th ' + tl + '>Stock</th><th ' + td + '>Price</th><th ' + td + '>24h%</th><th ' + td +
      '>Score</th><th ' + td + '>Signal</th><th ' + td + '>Your P/L</th><th ' + tl + '>Why</th></tr>';
    rows.forEach(function (r) {
      var sc = r.a.score;
      html += '<tr' + (r.p ? ' style="background:#1f2d3a"' : '') + '>' +
        '<td ' + tl + '><b>' + esc(r.s.sym) + '</b></td>' +
        '<td ' + td + '>' + n2(r.s.price) + '</td>' +
        '<td ' + td + '><span style="color:' + col(r.a.ch) + '">' + n2(r.a.ch) + '</span></td>' +
        '<td ' + td + '><span style="color:' + col(sc) + '">' + (sc == null ? '-' : sc) + '</span></td>' +
        '<td ' + td + '><b style="color:' + col(sc >= 15 ? 1 : sc <= -15 ? -1 : 0) + '">' + r.a.sig + '</b></td>' +
        '<td ' + td + '><span style="color:' + col(r.pl) + '">' + (r.pl == null ? '' : n2(r.pl, 1) + '%') + '</span></td>' +
        '<td ' + tl + '>' + esc(r.note) + '</td></tr>';
    });
    html += '</table><p style="color:#888">Score -100..+100: trend 30%, RSI 20%, ' +
      'Bollinger 25%, 7-day average 25%. Statistics, not guarantees.</p>';
    body.innerHTML = html;
    var err = get('err', '');
    if (!filling) status(err ? 'Last error: ' + err : 'Updated ' + new Date(get('last', 0)).toLocaleTimeString());
  }

  function mount() {
    var host = document.getElementById('stockmarketroot');
    if (!host || !document.querySelector("ul[class^='stock_']")) { setTimeout(mount, 500); return; }
    if (document.getElementById('tsac-root')) return;
    root = document.createElement('div');
    root.id = 'tsac-root';
    root.style.cssText = 'background:#1d1f22;color:#ddd;border:1px solid #444;border-radius:8px;' +
      'margin:10px 0;font:12px Arial;overflow:auto;max-height:80vh';
    root.innerHTML = '<div style="padding:8px;background:#26292d;display:flex;gap:8px;align-items:center">' +
      '<b>Stock Advisor</b><span id="tsac-msg" style="color:#888;flex:1"></span>' +
      '<button id="tsac-hide" style="padding:4px 8px">Hide</button>' +
      '<button id="tsac-ref" style="padding:4px 8px">Refresh</button></div>' +
      '<div id="tsac-body" style="padding:6px"></div>';
    host.prepend(root);
    msg = root.querySelector('#tsac-msg');
    var body = root.querySelector('#tsac-body');
    root.querySelector('#tsac-ref').onclick = function () { poll(true); };
    root.querySelector('#tsac-hide').onclick = function () {
      var show = body.style.display === 'none';
      body.style.display = show ? '' : 'none';
      this.textContent = show ? 'Hide' : 'Show';
    };
    status('Starting...');
    draw();
    poll(false);
    setInterval(function () { poll(false); }, MIN);
  }
  mount();
})();
