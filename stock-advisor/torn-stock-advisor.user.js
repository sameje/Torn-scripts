// ==UserScript==
// @name         Torn Stock Advisor
// @namespace    torn-stock-advisor
// @version      1.1.0
// @description  Stock buy and sell signals, charts and benefit ROI using the official Torn API only. Advisory, never trades.
// @match        https://www.torn.com/page.php?sid=stocks*
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      api.torn.com
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/sameje/Torn-scripts/main/stock-advisor/torn-stock-advisor.user.js
// @updateURL    https://raw.githubusercontent.com/sameje/Torn-scripts/main/stock-advisor/torn-stock-advisor.user.js
// ==/UserScript==

/*
 * RULES COMPLIANCE (Torn scripting rules)
 * - All network traffic goes to api.torn.com (allowed on timers). No other site is contacted.
 * - The script never sends requests to torn.com pages, never clicks Torn's buttons and never trades.
 * - "Fill" buttons only type a number into an input box on the page you are viewing (no request).
 *   You still press Torn's own Buy / Sell button and confirm.
 *
 * API USE
 *   every minute : /v2/torn/stocks, /v2/user/stocks
 *   every 5 min  : /v2/user/money            (cash on hand, for "how many can I afford")
 *   every 6 h    : /v2/torn/{id}/stocks?cat=week|day   (chart history, ~70 calls spread over ~1.5 min)
 *   every 6 h    : /v2/torn/bank, /v2/market/pointsmarket
 *   daily        : /v2/torn/items            (item values, to price item-type stock benefits)
 * Only one open Torn tab polls at a time.
 *
 * TORN PDA / SETUP
 * - Plain fetch() to api.torn.com, the page's localStorage for settings and price history
 *   (never the key), a <style> tag for CSS.
 * - API key: in Torn PDA the script uses the key saved in PDA (placeholder below, filled in by
 *   PDA) and stores nothing. Elsewhere it is kept in the userscript manager's private storage
 *   (GM_getValue/GM_setValue), which pages and other scripts cannot read. Only if neither exists
 *   does it fall back to the page's localStorage. The key is never logged.
 * - Waits for Torn's stock list, then adds its panel at the top of the stock market section.
 * - Alerts show as an in-page banner on PDA instead of a blocking pop-up.
 */

(function () {
  'use strict';

  window.__tornStockAdvisorLoaded = true;
  // Wait until Torn has drawn its stock list, then start (once per page).
  let bootTries = 0;
  function boot() {
    if (!document.querySelector("ul[class^='stock_']") || !document.getElementById('stockmarketroot')) {
      bootTries++;
      setTimeout(boot, 500); return;
    }
    if (window.__tornStockAdvisor || document.getElementById('tsa-btn')) return;
    window.__tornStockAdvisor = true;
    try { main(); } catch (e) { crashBadge(e); }
  }
  function crashBadge(e) {
    console.error('[Torn Stock Advisor] start-up failed:', e);
    const b = document.createElement('button');
    b.textContent = '📈 Stocks: error (tap)';
    b.style.cssText = 'position:fixed;bottom:170px;right:12px;z-index:2147483000;background:#a33;color:#fff;border:none;border-radius:20px;padding:10px 14px;font:bold 13px Arial';
    b.onclick = () => { b.textContent = 'Stock Advisor failed to start: ' + (e && e.message || e); };
    document.body.appendChild(b);
  }
  boot();

  function main() {

  // ---------- constants ----------
  const API = 'https://api.torn.com/v2';
  const POLL_MS = 60e3;
  const SAMPLE_MS = 5 * 60e3;
  const HOUR = 3600e3, DAY = 24 * HOUR;
  const HISTORY_MS = 14 * DAY;
  const BACKFILL_EVERY_MS = 6 * HOUR;
  const BACKFILL_GAP_MS = 20 * 60e3;
  const BACKFILL_DELAY_MS = 1500; // ~40 calls/min, leaves room for polling and your other scripts
  const ON_STOCK_PAGE = /sid=stocks/i.test(location.href);
  const IS_PDA = typeof window.PDA_httpGet === 'function' || /com\.manuito\.tornpda/i.test(navigator.userAgent);
  const K = {
    key: 'tsa_api_key', tos: 'tsa_tos_ok',
    hist: 'tsa_history', cache: 'tsa_cache', lastPoll: 'tsa_last_poll', backfill: 'tsa_backfill',
    money: 'tsa_money', bank: 'tsa_bank', points: 'tsa_points', items: 'tsa_items',
    apiState: 'tsa_api_state', rate: 'tsa_rate', settings: 'tsa_settings', watch: 'tsa_watch', hidden: 'tsa_hidden', notified: 'tsa_notified',
  };
  const DEFAULTS = {
    takeProfit: 10, stopLoss: 8, notify: true, notifyWatchOnly: false, btnSide: 'right', compact: false,
  };

  // Storage: the page's localStorage (prefix tsa:), like other scripts that work in Torn PDA.
  const get = (k, d) => {
    try { const raw = localStorage.getItem('tsa:' + k); return raw == null ? d : JSON.parse(raw); } catch (e) { return d; }
  };
  const set = (k, v) => {
    try { localStorage.setItem('tsa:' + k, JSON.stringify(v)); } catch (e) { console.warn('[Torn Stock Advisor] storage full', e); }
  };
  const addStyle = (css) => {
    const st = document.createElement('style'); st.textContent = css; (document.head || document.documentElement).appendChild(st);
  };
  const S = () => Object.assign({}, DEFAULTS, get(K.settings, {}));
  const setS = (patch) => set(K.settings, Object.assign(S(), patch));

  // ---------- API ----------
  // Error handling follows Torn's API rules:
  // - no request unless the key is 16 alphanumeric characters
  // - every response is checked for the fields we expect (fail closed: bad data is never stored)
  // - codes 2, 10, 13 (and 18, key paused) are permanent: all requests stop until you press Retry
  // - code 5 (rate limit, 100/min shared with your other scripts, fixed windows reset at :00):
  //   pause until the next minute. We also cap ourselves at OWN_LIMIT calls per minute.
  const KEY_RE = /^[A-Za-z0-9]{16}$/;
  const OWN_LIMIT = 50;
  const PERMANENT = [2, 10, 13, 18];
  const ENDPOINT_ONLY = [3, 4, 6, 7, 16, 19, 21, 22, 23]; // wrong selection / access: skip that endpoint until Retry
  const ERR_TEXT = {
    0: 'Unknown error', 1: 'Key is empty', 2: 'Incorrect key', 3: 'Wrong type', 4: 'Wrong fields', 5: 'Too many requests',
    6: 'Incorrect ID', 7: 'Incorrect ID-entity relation', 8: 'IP block', 9: 'API disabled', 10: 'Key owner is in federal jail',
    11: 'Key change error', 12: 'Key read error', 13: 'Key disabled due to owner inactivity', 14: 'Daily read limit reached',
    15: 'Temporary error', 16: 'Access level of this key is not high enough', 17: 'Backend error', 18: 'API key paused by the owner',
    19: 'Must be migrated to crimes 2.0', 20: 'Race not yet finished', 21: 'Incorrect category', 22: 'Only available in API v1',
    23: 'Only available in API v2', 24: 'Closed temporarily',
  };
  const log = (...a) => console.warn('[Torn Stock Advisor]', ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  class ApiError extends Error {
    constructor(code, msg, path) { super(`API error ${code}: ${msg}`); this.code = code; this.path = path; }
  }
  const apiState = () => Object.assign({ halted: null, pauseUntil: 0, denied: {} }, get(K.apiState, {}));
  const setApiState = (patch) => set(K.apiState, Object.assign(apiState(), patch));
  const endpointOf = (path) => path.split('?')[0].replace(/\/\d+\//, '/{id}/');
  // ---------- API key storage (see header) ----------
  const PDA_KEY = '###PDA-APIKEY###'; // Torn PDA replaces this with your PDA key; elsewhere it stays as is
  const pdaKey = KEY_RE.test(PDA_KEY) ? PDA_KEY : '';
  const HAS_GM = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
  const LS_KEY = 'tsa:' + K.key;
  const getKey = () => {
    if (pdaKey) return pdaKey;
    if (HAS_GM) { try { return GM_getValue(K.key, '') || ''; } catch (e) { return ''; } }
    return get(K.key, '');
  };
  const setKey = (v) => {
    if (pdaKey) return; // PDA's key is used, nothing to store
    if (HAS_GM) { try { GM_setValue(K.key, v); return; } catch (e) { /* fall through */ } }
    set(K.key, v);
  };
  // Move a key saved by older versions out of the page's localStorage.
  try {
    const old = localStorage.getItem(LS_KEY);
    if (old != null && (pdaKey || HAS_GM)) {
      if (!pdaKey && !getKey()) setKey(JSON.parse(old));
      localStorage.removeItem(LS_KEY);
    }
  } catch (e) { /* ignore */ }
  const keyOk = () => KEY_RE.test(getKey());

  // Shared (all tabs) per-minute call counter, aligned with Torn's fixed windows.
  async function takeSlot() {
    for (;;) {
      const now = Date.now(), win = Math.floor(now / 60e3);
      const r = get(K.rate, {});
      if (r.win !== win) { set(K.rate, { win, n: 1 }); return; }
      if (r.n < OWN_LIMIT) { set(K.rate, { win, n: r.n + 1 }); return; }
      await sleep((win + 1) * 60e3 - now + 500);
    }
  }

  // GET an API path. `valid(json)` must return true for the data to be accepted.
  async function api(path, valid) {
    const key = getKey();
    if (!KEY_RE.test(key)) throw new ApiError(1, 'No valid API key (16 letters/numbers) set', path);
    const st = apiState();
    if (st.halted) throw new ApiError(st.halted.code, st.halted.msg + ' (requests stopped, press Retry)', path);
    if (st.denied[endpointOf(path)]) throw new ApiError(st.denied[endpointOf(path)], 'skipped, ' + ERR_TEXT[st.denied[endpointOf(path)]], path);
    if (Date.now() < st.pauseUntil) throw new ApiError(5, 'paused until ' + new Date(st.pauseUntil).toLocaleTimeString(), path);
    await takeSlot();

    const url = `${API}${path}${path.includes('?') ? '&' : '?'}key=${encodeURIComponent(key)}&comment=StockAdvisor`;
    let text;
    try {
      text = await httpGet(url);
    } catch (e) {
      log('Network problem on', path, e.message);
      throw new ApiError(-1, e.message, path);
    }
    let j;
    try { j = JSON.parse(text); } catch (e) {
      log('Response was not JSON on', path, String(text).slice(0, 200));
      throw new ApiError(-1, 'Invalid response', path);
    }
    if (j && j.error) {
      const code = Number(j.error.code), msg = j.error.error || ERR_TEXT[code] || 'Unknown';
      log(`Error ${code} (${msg}) on ${path}`);
      handleError(code, msg, path);
      throw new ApiError(code, msg, path);
    }
    if (!j || typeof j !== 'object' || (valid && !valid(j))) {
      log('Unexpected response shape on', path, j);
      throw new ApiError(-1, 'Unexpected response, data ignored', path);
    }
    return j;
  }

  function handleError(code, msg, path) {
    const now = Date.now();
    if (PERMANENT.includes(code)) {
      setApiState({ halted: { code, msg, t: now } });
      log('Permanent key error. All requests stopped until you press Retry in the panel.');
    } else if (code === 5) {
      setApiState({ pauseUntil: (Math.floor(now / 60e3) + 1) * 60e3 + 1000 }); // next fixed window
    } else if (code === 8 || code === 9 || code === 24) {
      setApiState({ pauseUntil: now + 5 * 60e3 });
    } else if (code === 14) {
      setApiState({ pauseUntil: now + HOUR });
    } else if (ENDPOINT_ONLY.includes(code)) {
      const d = apiState().denied; d[endpointOf(path)] = code; setApiState({ denied: d });
    }
    // 0, 11, 12, 15, 17, 20: temporary, try again on the next cycle
  }

  function httpGet(url) {
    // Plain fetch: api.torn.com allows cross-origin requests from torn.com
    return fetch(url, { cache: 'no-store' }).then((r) => r.text());
  }

  const isArr = (k) => (j) => Array.isArray(j[k]);
  const V = {
    market: (j) => Array.isArray(j.stocks) && j.stocks.length > 0 && j.stocks.every((s) => s && s.id != null && s.acronym && s.market && typeof s.market.price === 'number'),
    mine: (j) => Array.isArray(j.stocks) && j.stocks.every((s) => s && s.id != null && typeof s.shares === 'number'),
    money: (j) => j.money && typeof j.money.wallet === 'number',
    bank: isArr('bank'), points: isArr('pointsmarket'), items: isArr('items'),
    chart: (j) => j.stocks && j.stocks.chart && Array.isArray(j.stocks.chart.history),
  };
  const fatal = (e) => e instanceof ApiError && (PERMANENT.includes(e.code) || e.code === 1 || Date.now() < apiState().pauseUntil);

  // ---------- polling ----------
  async function poll(force) {
    const now = Date.now();
    if (!keyOk() || apiState().halted) { render(); return; } // never call without a valid, working key
    if (!force && now - get(K.lastPoll, 0) < POLL_MS - 2000) { render(); badge(); return; }
    set(K.lastPoll, now);
    const c = get(K.cache, {});
    try {
      const market = await api('/torn/stocks', V.market);
      let mine = null;
      try { mine = await api('/user/stocks', V.mine); } catch (e) { if (fatal(e)) throw e; }
      const m = normMarket(market.stocks);
      const u = mine ? normMine(mine.stocks) : (c.mine || {});
      const gap = needsBackfill(m, now);
      set(K.cache, { t: now, market: m, mine: u, err: null });
      record(m, now);
      if (gap) backfill(Object.keys(m));
      await slowData(now, force);
    } catch (e) {
      const cc = get(K.cache, {}); cc.err = e.message; set(K.cache, cc);
    }
    render(); badge(); checkAlerts();
  }

  // Data that changes slowly: wallet, bank rates, points price, item values. Each one is optional.
  async function slowData(now, force) {
    const due = (k, ms) => force || !get(k, null) || now - (get(k, {}).t || 0) > ms;
    const jobs = [
      [K.money, 5 * 60e3, '/user/money', V.money, (r) => ({ wallet: r.money.wallet, vault: r.money.vault, city: r.money.city_bank, networth: r.money.daily_networth })],
      [K.bank, 6 * HOUR, '/torn/bank', V.bank, (r) => ({ rates: r.bank })],
      [K.points, 6 * HOUR, '/market/pointsmarket', V.points, (r) => {
        const costs = r.pointsmarket.map((l) => l.cost).filter((x) => x > 0);
        return { price: costs.length ? Math.min(...costs) : null };
      }],
      [K.items, DAY, '/torn/items', V.items, (r) => {
        const wanted = new Set(benefitItemNames());
        const map = {};
        r.items.forEach((it) => { if (it && it.name && wanted.has(it.name.toLowerCase())) map[it.name.toLowerCase()] = it.value && it.value.market_price; });
        return { prices: map };
      }],
    ];
    for (const [k, every, path, valid, pick] of jobs) {
      if (!due(k, every)) continue;
      try { set(k, Object.assign({ t: now }, pick(await api(path, valid)))); } catch (e) { if (fatal(e)) throw e; }
    }
  }

  function normMarket(list) {
    const o = {};
    (list || []).forEach((s) => {
      o[s.id] = {
        id: s.id, name: s.name, acronym: s.acronym, price: Number(s.market.price),
        investors: s.market.investors, cap: s.market.cap,
        bonus: s.bonus ? { passive: !!s.bonus.passive, frequency: s.bonus.frequency, requirement: Number(s.bonus.requirement), description: s.bonus.description } : null,
      };
    });
    return o;
  }
  function normMine(list) {
    const o = {};
    (list || []).forEach((s) => {
      o[s.id] = {
        shares: Number(s.shares) || 0,
        tx: (s.transactions || []).map((t) => ({ shares: t.shares, price: t.price, time: t.timestamp })),
        bonus: s.bonus || null,
      };
    });
    return o;
  }

  function record(stocks, now) {
    const hist = get(K.hist, {});
    for (const id in stocks) {
      const p = stocks[id].price;
      if (!p) continue;
      const arr = hist[id] || (hist[id] = []);
      const last = arr[arr.length - 1];
      if (!last || now - last[0] >= SAMPLE_MS) arr.push([now, p]); else last[1] = p;
      while (arr.length && now - arr[0][0] > HISTORY_MS) arr.shift();
    }
    set(K.hist, hist);
  }

  // ---------- history backfill ----------
  function needsBackfill(market, now) {
    const b = get(K.backfill, {});
    if (b.running && now - b.running < 30e3) return false;
    if (!b.done || now - b.done > BACKFILL_EVERY_MS) return true;
    const hist = get(K.hist, {});
    return Object.keys(market).some((id) => { const h = hist[id]; return !h || !h.length || now - h[h.length - 1][0] > BACKFILL_GAP_MS; });
  }

  let backfillState = null;
  async function backfill(ids) {
    if (backfillState) return;
    const jobs = [];
    ids.forEach((id) => jobs.push([id, 'week'], [id, 'day']));
    backfillState = { done: 0, total: jobs.length };
    render();
    for (let i = 0; i < jobs.length; i++) {
      const [id, cat] = jobs[i];
      set(K.backfill, Object.assign(get(K.backfill, {}), { running: Date.now() }));
      try {
        const r = await api(`/torn/${id}/stocks?cat=${cat}`, V.chart);
        const pts = r.stocks.chart.history
          .map((h) => [h.timestamp * 1000, Number(h.price)]).filter((h) => h[1] > 0);
        merge(id, pts);
      } catch (e) {
        if (e.code === 5 && !apiState().halted) {
          // Rate limited: wait for the next minute window, then retry this same stock.
          await sleep(Math.max(0, apiState().pauseUntil - Date.now()) + 500);
          i--;
          continue;
        }
        if (fatal(e) || (e.code && ENDPOINT_ONLY.includes(e.code))) { const c = get(K.cache, {}); c.err = 'History: ' + e.message; set(K.cache, c); break; }
      }
      backfillState.done++;
      render();
      await sleep(BACKFILL_DELAY_MS);
    }
    set(K.backfill, { done: Date.now(), running: 0 });
    backfillState = null;
    render(); badge();
  }

  function merge(id, pts) {
    const hist = get(K.hist, {});
    const now = Date.now();
    const slots = new Map();
    (hist[id] || []).concat(pts).sort((a, b) => a[0] - b[0]).forEach((p) => {
      if (now - p[0] <= HISTORY_MS) slots.set(Math.floor(p[0] / SAMPLE_MS), p);
    });
    hist[id] = [...slots.values()];
    set(K.hist, hist);
  }

  // ---------- indicators ----------
  // Forward-filled regular grid, so mixed-resolution history is comparable.
  function grid(series, now, step, span) {
    const out = [];
    if (!series.length) return out;
    const start = Math.max(series[0][0], now - span);
    let j = 0, last = null;
    for (let t = start; t <= now; t += step) {
      while (j < series.length && series[j][0] <= t) last = series[j++][1];
      if (last != null) out.push([t, last]);
    }
    return out;
  }
  function emaSeries(vals, n) {
    if (vals.length < n) return [];
    const k = 2 / (n + 1);
    const out = new Array(n - 1).fill(null);
    let e = vals.slice(0, n).reduce((a, b) => a + b, 0) / n;
    out.push(e);
    for (let i = n; i < vals.length; i++) { e = vals[i] * k + e * (1 - k); out.push(e); }
    return out;
  }
  function rsi(vals, n = 14) {
    if (vals.length <= n) return null;
    let g = 0, l = 0;
    for (let i = vals.length - n; i < vals.length; i++) { const d = vals[i] - vals[i - 1]; if (d > 0) g += d; else l -= d; }
    return g + l === 0 ? 50 : 100 * g / (g + l);
  }
  function bands(vals, n = 20, k = 2) {
    if (vals.length < n) return null;
    const w = vals.slice(-n);
    const mid = w.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - mid) ** 2, 0) / n);
    return { mid, up: mid + k * sd, lo: mid - k * sd };
  }
  const clamp = (x) => Math.max(-1, Math.min(1, x));

  function analyse(series, price, now) {
    const g5 = grid(series, now, SAMPLE_MS, DAY).map((p) => p[1]); g5.push(price);
    const gH = grid(series, now, HOUR, 7 * DAY).map((p) => p[1]); gH.push(price);
    const out = { reasons: [] };
    let score = 0, weight = 0;

    // Trend: 1h EMA vs 4h EMA on 5-minute prices (30%)
    const f = emaSeries(g5, 12), s = emaSeries(g5, 48);
    if (s.length && s[s.length - 1] != null) {
      const fe = f[f.length - 1], se = s[s.length - 1];
      const t = (fe - se) / se * 100;
      out.trend = t;
      score += clamp(t / 1.5) * 30; weight += 30;
      if (t > 0.5) out.reasons.push('uptrend');
      if (t < -0.5) out.reasons.push('downtrend');
      // Golden / death cross in the last 30 minutes
      for (let i = Math.max(48, f.length - 6); i < f.length; i++) {
        if (f[i - 1] <= s[i - 1] && f[i] > s[i]) out.cross = 'golden';
        if (f[i - 1] >= s[i - 1] && f[i] < s[i]) out.cross = 'death';
      }
      if (out.cross === 'golden') out.reasons.push('golden cross ✨');
      if (out.cross === 'death') out.reasons.push('death cross');
    }
    // RSI on 5-minute prices (20%)
    const r = rsi(g5, 14);
    if (r != null) {
      out.rsi = r;
      score += ((50 - r) / 50) * 20; weight += 20;
      if (r < 30) out.reasons.push('oversold');
      if (r > 70) out.reasons.push('overbought');
    }
    // Bollinger bands on hourly prices (25%)
    const b = bands(gH, 20, 2);
    if (b && b.up > b.lo) {
      const pos = (price - b.lo) / (b.up - b.lo); // 0 = bottom band, 1 = top band
      out.band = b; out.bandPos = pos;
      score += clamp((0.5 - pos) * 2) * 25; weight += 25;
      if (pos < 0.1) out.reasons.push('at bottom band');
      if (pos > 0.9) out.reasons.push('at top band');
      out.room = (b.up - price) / price * 100; // upside to top band
    }
    // Distance from 7-day average (25%)
    const w7 = gH.length >= 12 ? gH : null;
    if (w7) {
      const mean = w7.reduce((a, c) => a + c, 0) / w7.length;
      const sd = Math.sqrt(w7.reduce((a, c) => a + (c - mean) ** 2, 0) / w7.length);
      out.lo = Math.min(...w7); out.hi = Math.max(...w7);
      if (sd > 0) {
        const z = (price - mean) / sd; out.z = z;
        score += clamp(-z / 2) * 25; weight += 25;
      }
    }
    const at = (ms) => { for (let i = series.length - 1; i >= 0; i--) if (now - series[i][0] >= ms) return series[i][1]; return null; };
    const p1 = at(HOUR), p24 = at(DAY), p7 = at(7 * DAY);
    out.ch1h = p1 ? (price - p1) / p1 * 100 : null;
    out.ch24 = p24 ? (price - p24) / p24 * 100 : null;
    out.ch7d = p7 ? (price - p7) / p7 * 100 : null;
    out.spark = grid(series, now, HOUR, DAY).map((p) => p[1]).concat(price);

    out.score = weight >= 50 ? Math.round(score / weight * 100) : null;
    out.signal = out.score == null ? 'collecting'
      : out.score >= 40 ? 'STRONG BUY' : out.score >= 15 ? 'Buy'
      : out.score <= -40 ? 'STRONG SELL' : out.score <= -15 ? 'Sell' : 'Hold';
    return out;
  }

  // ---------- benefits / ROI ----------
  function parseBenefit(desc) {
    if (!desc) return null;
    let m = desc.match(/\$\s?([\d,]+)/);
    if (m) return { kind: 'cash', amount: Number(m[1].replace(/,/g, '')) };
    m = desc.match(/([\d,]+)\s*points?/i);
    if (m) return { kind: 'points', amount: Number(m[1].replace(/,/g, '')) };
    m = desc.match(/^\s*(\d+)\s*x\s+(.+?)\s*$/i);
    if (m) return { kind: 'item', qty: Number(m[1]), name: m[2] };
    return null;
  }
  function benefitItemNames() {
    const c = get(K.cache, {});
    return Object.values(c.market || {}).map((s) => parseBenefit(s.bonus && s.bonus.description))
      .filter((b) => b && b.kind === 'item').map((b) => b.name.toLowerCase());
  }
  function benefitValue(stock) {
    const b = stock.bonus && parseBenefit(stock.bonus.description);
    if (!b) return null;
    if (b.kind === 'cash') return b.amount;
    if (b.kind === 'points') { const p = get(K.points, {}).price; return p ? b.amount * p : null; }
    const v = (get(K.items, {}).prices || {})[b.name.toLowerCase()];
    return v ? v * b.qty : null;
  }
  function blocksOf(shares, req, passive) {
    if (!req) return 0;
    const b = Math.floor(Math.log2(shares / req + 1));
    return passive ? Math.min(b, 1) : b;
  }
  // Everything about the next benefit block for a stock
  function nextBlock(stock, owned) {
    const bo = stock.bonus;
    if (!bo || !bo.requirement) return null;
    const have = blocksOf(owned, bo.requirement, bo.passive);
    if (bo.passive && have >= 1) return { have, maxed: true };
    const targetShares = bo.requirement * (2 ** (have + 1) - 1);
    const need = Math.max(0, targetShares - owned);
    const cost = need * stock.price;
    const value = benefitValue(stock);
    const perDay = value && bo.frequency ? value / bo.frequency : null;
    // ROI uses the full price of the block (what those shares are worth), not just the top-up
    const blockCost = bo.requirement * 2 ** have * stock.price;
    const roi = perDay ? perDay * 365 / blockCost * 100 : null;
    return { have, need, cost, perDay, roi, targetShares };
  }
  function bestBankApr() {
    const rates = (get(K.bank, {}).rates || []).map((r) => Number(r.rate)).filter((x) => x > 0);
    return rates.length ? Math.max(...rates) : null;
  }

  function position(own, stock) {
    if (!own || !own.shares) return null;
    let cost = 0, n = 0;
    own.tx.forEach((t) => { cost += t.shares * t.price; n += t.shares; });
    const avg = n ? cost / n : null;
    const price = stock.price;
    const pos = { shares: own.shares, avg, value: own.shares * price, pnl: avg ? (price - avg) / avg * 100 : null, profit: avg ? (price - avg) * own.shares : null };
    const bo = stock.bonus;
    if (bo && bo.requirement) {
      pos.blocks = blocksOf(own.shares, bo.requirement, bo.passive);
      pos.spare = pos.blocks ? own.shares - bo.requirement * (2 ** pos.blocks - 1) : own.shares;
      const v = benefitValue(stock);
      pos.incomePerDay = v && bo.frequency && pos.blocks ? pos.blocks * v / bo.frequency : 0;
      pos.bonusReady = !!(own.bonus && own.bonus.available);
    }
    return pos;
  }

  function sellHint(pos, a) {
    if (!pos || pos.pnl == null) return '';
    const st = S();
    if (pos.pnl >= st.takeProfit && a.score != null && a.score <= 0) return `Take profit (+${pos.pnl.toFixed(1)}%, momentum fading)`;
    if (pos.pnl >= st.takeProfit) return `Target hit (+${pos.pnl.toFixed(1)}%), still rising`;
    if (pos.pnl <= -st.stopLoss && a.score != null && a.score < -15) return `Stop-loss zone (${pos.pnl.toFixed(1)}%)`;
    return '';
  }

  // One row of data per stock
  function buildRows() {
    const c = get(K.cache, {});
    const hist = get(K.hist, {});
    const now = Date.now();
    return Object.values(c.market || {}).map((s) => {
      const a = analyse(hist[s.id] || [], s.price, now);
      const own = (c.mine || {})[s.id];
      const pos = position(own, s);
      return { s, a, pos, hint: sellHint(pos, a), nb: nextBlock(s, own ? own.shares : 0), series: hist[s.id] || [] };
    });
  }

  // ---------- alerts (local desktop notifications, no network) ----------
  function notify(title, text) {
    try {
      // In-page banner on PDA; browser notification elsewhere when allowed, banner otherwise.
      if (IS_PDA || !window.Notification || Notification.permission !== 'granted') banner(`${title}: ${text}`);
      else if (window.Notification && Notification.permission === 'granted') new Notification(title, { body: text });
    } catch (e) { /* ignore */ }
  }
  function checkAlerts() {
    const st = S();
    if (!st.notify || !get(K.tos, false)) return;
    const watch = get(K.watch, []), hidden = get(K.hidden, []), sent = get(K.notified, {});
    const now = Date.now();
    buildRows().forEach((r) => {
      const mine = watch.includes(r.s.id) || !!r.pos;
      if (st.notifyWatchOnly && !mine) return;
      if (!r.pos && hidden.includes(r.s.id)) return;
      let msg = '';
      if (r.pos && /^(Take profit|Stop-loss)/.test(r.hint)) msg = r.hint;
      else if (r.a.signal === 'STRONG BUY') msg = `Strong buy signal (score ${r.a.score}) at $${r.s.price}`;
      if (!msg) return;
      const k = `${r.s.id}:${msg.split(' ')[0]}`;
      if (now - (sent[k] || 0) < 2 * HOUR) return;
      sent[k] = now;
      notify(`📈 ${r.s.acronym}`, msg);
    });
    set(K.notified, sent);
  }

  // ---------- Torn page helper: fill a number into the input you last clicked ----------
  let lastInput = null;
  // Only Torn's own stock market amount boxes qualify: never chat, search or any other text box.
  function isStockAmountInput(el) {
    if (!ON_STOCK_PAGE || !el || el.tagName !== 'INPUT') return false;
    if (!/^(text|number|tel)$/i.test(el.type || 'text')) return false;
    if (el.closest('#tsa-panel, #chatRoot, [class*="chat"], [id*="chat"], header, [class*="header"], [class*="search"]')) return false;
    return !!el.closest('#stockmarketroot, [class*="stockMarket"], [class*="stock-market"], [class*="stockmarket"]');
  }
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (isStockAmountInput(el)) lastInput = el;
  }, true);
  function fillAmount(n) {
    const v = String(Math.max(0, Math.floor(n)));
    try { if (navigator.clipboard) navigator.clipboard.writeText(v); } catch (e) { /* ignore */ }
    if (lastInput && document.contains(lastInput) && isStockAmountInput(lastInput)) {
      // Typing into a text box only: no request is sent, nothing is clicked.
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(lastInput, v);
      lastInput.dispatchEvent(new Event('input', { bubbles: true }));
      lastInput.dispatchEvent(new Event('change', { bubbles: true }));
      lastInput.focus();
      toast(`Filled ${Number(v).toLocaleString()} shares. Check it, then press Torn's button.`);
    } else {
      toast(`Copied ${Number(v).toLocaleString()} to clipboard.${ON_STOCK_PAGE ? ' Click Torn\'s amount box first to fill it directly.' : ''}`);
    }
  }

  // ---------- UI ----------
  addStyle(`
    #tsa-btn{position:fixed;bottom:80px;z-index:2147483000;background:#2b6cb0;color:#fff;border:none;border-radius:20px;padding:8px 12px;font:bold 12px Arial;cursor:pointer;box-shadow:0 2px 6px #0006}
    #tsa-panel{position:fixed;bottom:120px;z-index:2147483000;width:min(880px,96vw);max-height:75vh;overflow:auto;background:#1d1f22;color:#ddd;border:1px solid #444;border-radius:8px;font:12px Arial;box-shadow:0 4px 14px #000a;display:none}
    #tsa-panel header{position:sticky;top:0;z-index:2;background:#26292d;padding:6px 8px;border-bottom:1px solid #444}
    #tsa-panel .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
    #tsa-panel .tabs button{background:none;border:none;border-bottom:2px solid transparent;color:#aaa;padding:4px 8px;cursor:pointer;font-weight:bold}
    #tsa-panel .tabs button.on{color:#fff;border-bottom-color:#4a90e2}
    #tsa-panel table{width:100%;border-collapse:collapse}
    #tsa-panel th,#tsa-panel td{padding:4px 6px;border-bottom:1px solid #333;text-align:right;white-space:nowrap}
    #tsa-panel.compact th,#tsa-panel.compact td{padding:2px 4px}
    #tsa-panel th{cursor:pointer;color:#aaa;background:#1d1f22}
    #tsa-panel td.l,#tsa-panel th.l{text-align:left}
    #tsa-panel td.wrap{white-space:normal;text-align:left;min-width:140px}
    #tsa-panel tbody tr:hover td{background:#2a2e33}
    #tsa-panel input,#tsa-panel select{background:#111;color:#ddd;border:1px solid #555;border-radius:4px;padding:3px}
    #tsa-panel button.b{background:#3a3f45;color:#ddd;border:1px solid #555;border-radius:4px;padding:2px 8px;cursor:pointer}
    #tsa-panel button.b:hover{background:#4a5058}
    #tsa-panel .card{background:#25282c;border:1px solid #3a3d42;border-radius:6px;padding:8px;margin:8px}
    #tsa-panel .kpis{display:flex;gap:8px;flex-wrap:wrap;margin:8px}
    #tsa-panel .kpi{background:#25282c;border:1px solid #3a3d42;border-radius:6px;padding:6px 10px;min-width:110px}
    #tsa-panel .kpi b{display:block;font-size:15px;color:#fff}
    .tsa-g{color:#5fd36b !important}.tsa-r{color:#ff6b6b !important}.tsa-y{color:#e6c04c}.tsa-m{color:#888}.tsa-bl{color:#6fb1ff !important}
    .tsa-own td{background:#1f2d3a}
    #tsa-panel .tsa-name{color:#fff !important}
    .tsa-star{cursor:pointer;color:#666}.tsa-star.on{color:#f5c542}
    #tsa-root{margin:10px 0;position:relative;z-index:5;clear:both}
    #tsa-root #tsa-btn{position:static;display:block;width:100%;border-radius:6px;text-align:left;padding:10px 12px;font-size:13px;box-shadow:none}
    #tsa-root #tsa-panel{position:static;width:auto;max-height:80vh;margin-top:4px;box-shadow:none}
    #tsa-toast{position:fixed;bottom:40px;left:50%;transform:translateX(-50%);background:#333;color:#fff;padding:8px 14px;border-radius:6px;z-index:100000;font:12px Arial;display:none}
    #tsa-panel .legend span{margin-right:10px}
    #tsa-banner{position:fixed;top:60px;left:50%;transform:translateX(-50%);z-index:100000;display:flex;flex-direction:column;gap:4px;width:min(420px,94vw)}
    #tsa-banner div{background:#1f3b57;color:#fff;border:1px solid #4a90e2;border-radius:6px;padding:8px 10px;font:12px Arial;box-shadow:0 2px 8px #0008;cursor:pointer}
    @media (max-width:600px){
      #tsa-btn{padding:10px 14px;font-size:13px}
      #tsa-panel td.wrap{min-width:110px}
      #tsa-panel .hide-sm{display:none}
      #tsa-panel button.b{padding:6px 10px}
      #tsa-panel .tabs button{padding:8px 10px}
      #tsa-panel input,#tsa-panel select{padding:6px;font-size:14px}
      #tsa-panel .kpi{min-width:42%}
    }
  `);

  const btn = document.createElement('button'); btn.id = 'tsa-btn'; btn.textContent = '📈 Stock Advisor';
  const panel = document.createElement('div'); panel.id = 'tsa-panel';
  const toastEl = document.createElement('div'); toastEl.id = 'tsa-toast';
  // Draw inline at the top of Torn's stock market page (same approach that works in Torn PDA).
  const root = document.createElement('div'); root.id = 'tsa-root';
  root.append(btn, panel);
  document.body.append(toastEl);
  function mount() {
    if (document.contains(root)) return true;
    const a = document.getElementById('stockmarketroot');
    if (!a) return false;
    a.prepend(root); // top of Torn's stock market section
    return true;
  }
  mount();
  // If Torn re-renders the page and drops our box, put it back (display only, no requests).
  new MutationObserver(() => { if (!document.contains(root)) mount(); }).observe(document.body, { childList: true, subtree: true });
  function place() {
    const side = S().btnSide;
    ['left', 'right'].forEach((p) => { btn.style[p] = p === side ? '12px' : ''; panel.style[p] = p === side ? '12px' : ''; });
    panel.classList.toggle('compact', !!S().compact);
  }
  place();
  btn.onclick = () => { panel.style.display = panel.style.display === 'block' ? 'none' : 'block'; setS({ open: panel.style.display === 'block' }); render(); badge(); };
  if (S().open !== false) panel.style.display = 'block'; // open by default; remembers if you collapse it
  let toastTimer;
  function banner(t) {
    let box = document.getElementById('tsa-banner');
    if (!box) { box = document.createElement('div'); box.id = 'tsa-banner'; document.body.append(box); }
    const d = document.createElement('div'); d.textContent = t + '  (tap to close)';
    d.onclick = () => d.remove();
    box.append(d);
    setTimeout(() => d.remove(), 20000);
  }
  function toast(t) { toastEl.textContent = t; toastEl.style.display = 'block'; clearTimeout(toastTimer); toastTimer = setTimeout(() => (toastEl.style.display = 'none'), 3500); }

  const ui = { tab: 'signals', sortKey: 'score', sortDir: -1, filter: 'all', detail: null, range: 'day', search: '' };
  const fmt = (n, d = 2) => n == null || isNaN(n) ? '–' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const money = (n) => n == null || isNaN(n) ? '–' : (n < 0 ? '-$' : '$') + Math.round(Math.abs(n)).toLocaleString('en-US');
  const short = (n) => {
    if (n == null || isNaN(n)) return '–';
    const a = Math.abs(n);
    const s = a >= 1e9 ? (a / 1e9).toFixed(2) + 'b' : a >= 1e6 ? (a / 1e6).toFixed(1) + 'm' : a >= 1e3 ? (a / 1e3).toFixed(0) + 'k' : a.toFixed(0);
    return (n < 0 ? '-$' : '$') + s;
  };
  const cls = (n) => n == null ? 'tsa-m' : n > 0 ? 'tsa-g' : n < 0 ? 'tsa-r' : '';
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sigCls = (sig) => /BUY|Buy/.test(sig) ? 'tsa-g' : /SELL|Sell/.test(sig) ? 'tsa-r' : 'tsa-m';

  function spark(vals, w = 70, h = 18) {
    if (!vals || vals.length < 2) return '';
    const mn = Math.min(...vals), mx = Math.max(...vals), rg = mx - mn || 1;
    const pts = vals.map((v, i) => `${(i / (vals.length - 1) * w).toFixed(1)},${(h - (v - mn) / rg * h).toFixed(1)}`).join(' ');
    const col = vals[vals.length - 1] >= vals[0] ? '#5fd36b' : '#ff6b6b';
    return `<svg width="${w}" height="${h}" style="vertical-align:middle"><polyline fill="none" stroke="${col}" stroke-width="1.3" points="${pts}"/></svg>`;
  }

  function bigChart(series, price, range, avg) {
    const now = Date.now();
    const span = range === 'week' ? 7 * DAY : range === 'hour6' ? 6 * HOUR : DAY;
    const step = range === 'week' ? HOUR : SAMPLE_MS;
    const g = grid(series, now, step, span).concat([[now, price]]);
    if (g.length < 3) return '<div class="tsa-m" style="padding:20px">Not enough history yet.</div>';
    const vals = g.map((p) => p[1]);
    const W = 800, H = 220, P = 44;
    const ef = emaSeries(vals, 12), es = emaSeries(vals, 48);
    const bb = vals.map((_, i) => (i >= 19 ? bands(vals.slice(0, i + 1), 20, 2) : null));
    const all = vals.concat(bb.filter(Boolean).flatMap((b) => [b.up, b.lo]));
    if (avg) all.push(avg);
    const mn = Math.min(...all), mx = Math.max(...all), rg = mx - mn || 1;
    const x = (i) => P + i / (vals.length - 1) * (W - P - 10);
    const y = (v) => 10 + (1 - (v - mn) / rg) * (H - 30);
    const line = (arr, col, wd = 1.5) => {
      const pts = arr.map((v, i) => (v == null ? null : `${x(i).toFixed(1)},${y(v).toFixed(1)}`)).filter(Boolean).join(' ');
      return pts ? `<polyline fill="none" stroke="${col}" stroke-width="${wd}" points="${pts}"/>` : '';
    };
    const upPts = bb.map((b, i) => (b ? `${x(i).toFixed(1)},${y(b.up).toFixed(1)}` : null)).filter(Boolean);
    const loPts = bb.map((b, i) => (b ? `${x(i).toFixed(1)},${y(b.lo).toFixed(1)}` : null)).filter(Boolean).reverse();
    const area = upPts.length ? `<polygon fill="#4a90e22a" points="${upPts.concat(loPts).join(' ')}"/>` : '';
    let ticks = '';
    for (let i = 0; i <= 4; i++) {
      const v = mn + rg * i / 4;
      ticks += `<text x="2" y="${y(v) + 3}" fill="#888" font-size="10">${v.toFixed(2)}</text><line x1="${P}" x2="${W - 10}" y1="${y(v)}" y2="${y(v)}" stroke="#333"/>`;
    }
    const avgLine = avg ? `<line x1="${P}" x2="${W - 10}" y1="${y(avg)}" y2="${y(avg)}" stroke="#6fb1ff" stroke-dasharray="4 3"/><text x="${W - 130}" y="${y(avg) - 3}" fill="#6fb1ff" font-size="10">your avg ${avg.toFixed(2)}</text>` : '';
    const lab = (d) => (range === 'week' ? d.toLocaleDateString() : d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }));
    return `<svg viewBox="0 0 ${W} ${H}" width="100%" style="max-height:240px">${ticks}${area}${avgLine}
      ${line(vals, '#e8e8e8', 1.6)}${line(ef, '#f5c542', 1.2)}${line(es, '#ff9f43', 1.2)}
      <text x="${P}" y="${H - 4}" fill="#888" font-size="10">${lab(new Date(g[0][0]))}</text><text x="${W - 70}" y="${H - 4}" fill="#888" font-size="10">${lab(new Date(now))}</text></svg>
      <div class="legend tsa-m" style="padding:0 8px"><span style="color:#e8e8e8">■ price</span><span style="color:#f5c542">■ EMA 12</span><span style="color:#ff9f43">■ EMA 48</span><span style="color:#4a90e2">■ Bollinger band</span>${avg ? '<span class="tsa-bl">-- your average buy</span>' : ''}</div>`;
  }

  const TOS_HTML = `
    <div class="card" style="line-height:1.5">
      <b>Torn Stock Advisor – Terms of Service</b><br>
      This script reads data from the official Torn API (api.torn.com) only: stock prices and chart history,
      your own stock holdings, your money (to size suggestions), City Bank rates, points market and item values
      (to price stock benefits). It contacts no other website, never sends requests to Torn pages and never
      buys or sells for you.
      <table style="margin-top:6px">
        <tr><th class="l">Data Storage</th><td class="wrap">Only locally: settings and stock price history are saved in plain text in torn.com's page localStorage on this device, where other scripts on torn.com can read them. Your API key is not kept there (see below).</td></tr>
        <tr><th class="l">Data Sharing</th><td class="wrap">Nobody</td></tr>
        <tr><th class="l">Purpose of Use</th><td class="wrap">Personal gain: buy / sell suggestions and benefit-block planning for your own stock trading</td></tr>
        <tr><th class="l">Key Storage &amp; Sharing</th><td class="wrap">${pdaKey ? 'Not stored / Not shared: in Torn PDA the script uses the key you saved in PDA and stores no copy.' : HAS_GM ? 'Stored / Used only for automation (API polling): kept in your userscript manager\'s private storage on this device, which web pages and other scripts cannot read.' : 'Stored / Used only for automation (API polling): your userscript app has no private storage, so the key is kept in plain text in torn.com\'s localStorage on this device, where other scripts on torn.com can read it.'} The key is only ever sent to api.torn.com and is never logged or shared.</td></tr>
        <tr><th class="l">Key Access Level</th><td class="wrap">Limited (user: stocks, money · torn: stocks, bank, items · market: pointsmarket)</td></tr>
      </table>
      <p class="tsa-key-row">${pdaKey ? '<span class="tsa-m">Uses the API key saved in Torn PDA.</span> <button class="b" id="tsa-accept">Accept</button>' : '<input id="tsa-key" type="password" placeholder="API key (Limited)" size="22" autocomplete="off" autocapitalize="off" spellcheck="false"> <button class="b" id="tsa-accept">Accept &amp; save key</button>'}</p>
    </div>`;

  function statusBox() {
    const st = apiState();
    if (st.halted) {
      return `<div class="row" style="background:#4a1f1f;border:1px solid #a33;border-radius:6px;padding:6px;margin:6px 0">
        <span>⛔ <b>API error ${st.halted.code}: ${esc(st.halted.msg)}.</b> All requests are stopped so your key isn't hammered.
        Fix it in Torn (key, jail, inactivity, paused key), then press Retry.</span>
        <button class="b" id="tsa-retry">Retry</button><button class="b" id="tsa-reset2">Change key</button></div>`;
    }
    const bits = [];
    if (Date.now() < st.pauseUntil) bits.push(`⏸ API paused until ${new Date(st.pauseUntil).toLocaleTimeString()} (rate limit or Torn-side block)`);
    const den = Object.entries(st.denied || {});
    if (den.length) bits.push('Skipped: ' + den.map(([ep, code]) => `${ep} (error ${code}: ${ERR_TEXT[code] || ''})`).join(', '));
    return bits.length ? `<div class="row tsa-y" style="padding:4px 0">${esc(bits.join(' · '))}${den.length ? ' <button class="b" id="tsa-retry">Retry</button>' : ''}</div>` : '';
  }
  const clearApiState = () => set(K.apiState, { halted: null, pauseUntil: 0, denied: {} });

  function header(c) {
    const now = Date.now();
    const hist = get(K.hist, {});
    const spans = Object.values(hist).filter((h) => h.length).map((h) => now - h[0][0]);
    const hrs = spans.length ? Math.min(...spans) / HOUR : 0;
    const histTxt = hrs >= 48 ? (hrs / 24).toFixed(1) + ' days' : hrs.toFixed(1) + 'h';
    const age = c.t ? Math.round((now - c.t) / 1000) + 's ago' : 'never';
    const tab = (id, label) => `<button data-tab="${id}" class="${ui.tab === id && ui.detail == null ? 'on' : ''}">${label}</button>`;
    return `<header>
      <div class="row"><b>📈 Stock Advisor</b>
        <span class="tsa-m">updated ${age} · ${histTxt} history</span>
        ${backfillState ? `<span class="tsa-y">loading history ${backfillState.done}/${backfillState.total}…</span>` : ''}
        ${!apiState().halted && c.err ? `<span class="tsa-r">${esc(c.err)}</span>` : ''}
        <span style="flex:1"></span><button class="b" id="tsa-refresh" title="Fetch now">⟳</button><button class="b" id="tsa-close">✕</button></div>
      ${statusBox()}
      <div class="row tabs">${tab('signals', 'Signals')}${tab('portfolio', 'Portfolio')}${tab('roi', 'Benefit ROI')}${tab('settings', 'Settings')}</div>
    </header>`;
  }

  function render() {
    if (panel.style.display !== 'block') return;
    place();
    if (!get(K.tos, false) || !keyOk()) {
      panel.innerHTML = TOS_HTML;
      panel.querySelector('#tsa-accept').onclick = () => {
        const inp = panel.querySelector('#tsa-key');
        const v = pdaKey || (inp ? inp.value.trim() : '');
        if (!KEY_RE.test(v)) { toast('That does not look like a 16-character API key.'); return; }
        if (inp) inp.value = '';
        setKey(v); set(K.tos, true); clearApiState(); poll(true);
      };
      return;
    }
    // Don't redraw while the user is typing in one of our inputs (except search, which re-renders itself)
    const active = document.activeElement;
    if (active && panel.contains(active) && active.tagName === 'INPUT' && active.id !== 'tsa-search') return;
    const c = get(K.cache, {});
    const scroll = panel.scrollTop;
    const rows = buildRows();
    let body;
    if (ui.detail != null) body = detailView(rows.find((r) => String(r.s.id) === String(ui.detail)));
    else if (ui.tab === 'signals') body = signalsView(rows);
    else if (ui.tab === 'portfolio') body = portfolioView(rows);
    else if (ui.tab === 'roi') body = roiView(rows);
    else body = settingsView();
    panel.innerHTML = header(c) + body;
    panel.scrollTop = scroll;
    wire();
  }

  function signalsView(rows) {
    const watch = get(K.watch, []), hidden = get(K.hidden, []);
    const q = ui.search.toLowerCase();
    rows = rows.filter((r) => {
      if (q && !(r.s.acronym.toLowerCase().includes(q) || r.s.name.toLowerCase().includes(q))) return false;
      if (ui.filter === 'all') return !hidden.includes(r.s.id);
      if (ui.filter === 'owned') return !!r.pos;
      if (ui.filter === 'watch') return watch.includes(r.s.id);
      if (ui.filter === 'buy') return /BUY|Buy/.test(r.a.signal) && !hidden.includes(r.s.id);
      if (ui.filter === 'sell') return /SELL|Sell/.test(r.a.signal) || /^(Take|Stop)/.test(r.hint);
      if (ui.filter === 'hidden') return hidden.includes(r.s.id);
      return true;
    });
    const keyFn = {
      name: (r) => r.s.acronym, price: (r) => r.s.price, ch1h: (r) => r.a.ch1h ?? -1e9, ch24: (r) => r.a.ch24 ?? -1e9,
      ch7d: (r) => r.a.ch7d ?? -1e9, rsi: (r) => r.a.rsi ?? -1, score: (r) => r.a.score ?? -999, room: (r) => r.a.room ?? -1e9,
      pnl: (r) => (r.pos ? r.pos.pnl ?? -1e9 : -1e9),
    }[ui.sortKey] || ((r) => r.a.score ?? -999);
    rows.sort((x, y) => { const a = keyFn(x), b = keyFn(y); return (a > b ? 1 : a < b ? -1 : 0) * ui.sortDir; });
    const arrow = (k) => (ui.sortKey === k ? (ui.sortDir < 0 ? ' ▾' : ' ▴') : '');
    const th = (k, l, extra = '') => `<th data-k="${k}" ${extra}>${l}${arrow(k)}</th>`;
    const f = (id, l) => `<option value="${id}" ${ui.filter === id ? 'selected' : ''}>${l}</option>`;
    let html = `<div class="row" style="padding:6px 8px">
        <select id="tsa-filter">${f('all', 'All stocks')}${f('buy', 'Buy signals')}${f('sell', 'Sell signals')}${f('owned', 'Owned')}${f('watch', '★ Watchlist')}${f('hidden', 'Hidden')}</select>
        <input id="tsa-search" placeholder="Search…" size="10" value="${esc(ui.search)}">
        <span class="tsa-m">Click a stock for its chart and trade helper. ★ adds it to your watchlist.</span></div>
      <table><thead><tr><th class="l"></th>${th('name', 'Stock', 'class="l"')}${th('price', 'Price')}<th class="hide-sm">24h</th>${th('ch1h', '1h %', 'class="hide-sm"')}${th('ch24', '24h %')}${th('ch7d', '7d %', 'class="hide-sm"')}
      ${th('rsi', 'RSI', 'class="hide-sm"')}${th('room', 'To top band', 'class="hide-sm"')}${th('score', 'Score')}<th>Signal</th>${th('pnl', 'Your P/L')}<th class="l">Why</th></tr></thead><tbody>`;
    for (const r of rows) {
      const note = r.hint || r.a.reasons.join(', ');
      html += `<tr class="${r.pos ? 'tsa-own' : ''}" data-open="${r.s.id}" style="cursor:pointer" title="${esc(r.s.name)}">
        <td class="l"><span class="tsa-star ${watch.includes(r.s.id) ? 'on' : ''}" data-star="${r.s.id}">★</span></td>
        <td class="l"><b class="tsa-name">${esc(r.s.acronym)}</b></td><td>${fmt(r.s.price)}</td>
        <td class="hide-sm">${spark(r.a.spark)}</td>
        <td class="${cls(r.a.ch1h)} hide-sm">${fmt(r.a.ch1h)}</td><td class="${cls(r.a.ch24)}">${fmt(r.a.ch24)}</td><td class="${cls(r.a.ch7d)} hide-sm">${fmt(r.a.ch7d)}</td>
        <td class="hide-sm">${fmt(r.a.rsi, 0)}</td><td class="hide-sm ${cls(r.a.room)}">${r.a.room != null ? fmt(r.a.room, 1) + '%' : '–'}</td>
        <td class="${cls(r.a.score)}">${r.a.score ?? '–'}</td><td class="${sigCls(r.a.signal)}"><b>${r.a.signal}</b></td>
        <td class="${cls(r.pos && r.pos.pnl)}">${r.pos ? `${fmt(r.pos.pnl, 1)}% <span class="tsa-m">${short(r.pos.profit)}</span>` : ''}</td>
        <td class="wrap">${esc(note)}</td></tr>`;
    }
    html += `</tbody></table>
      <div class="tsa-m" style="padding:8px">Score (−100…+100) = trend 30% (EMA 1h vs 4h) + RSI 20% + Bollinger band position 25% (hourly, 20h) + distance from the 7-day average 25%.
      "To top band" is the upside to the upper Bollinger band, a rough short-term target. Signals are statistics on past prices, not guarantees.</div>`;
    return html;
  }

  function detailView(r) {
    if (!r) { ui.detail = null; return ''; }
    const wallet = get(K.money, {}).wallet || 0;
    const canBuy = Math.floor(wallet / r.s.price);
    const nb = r.nb;
    const rg = (id, l) => `<button class="b" data-range="${id}" style="${ui.range === id ? 'border-color:#4a90e2' : ''}">${l}</button>`;
    return `<div class="row" style="padding:6px 8px"><button class="b" id="tsa-back">← Back</button>
      <b class="tsa-name" style="font-size:14px">${esc(r.s.acronym)}</b><span class="tsa-name">${esc(r.s.name)}</span>
      <span class="${sigCls(r.a.signal)}"><b>${r.a.signal}</b> (${r.a.score ?? '–'})</span>
      <span class="tsa-m">${esc(r.a.reasons.join(', '))}</span><span style="flex:1"></span>${rg('hour6', '6H')}${rg('day', '24H')}${rg('week', '1W')}</div>
      <div class="card">${bigChart(r.series, r.s.price, ui.range, r.pos && r.pos.avg)}</div>
      <div class="kpis">
        <div class="kpi">Price<b>$${fmt(r.s.price)}</b></div>
        <div class="kpi">24h / 7d<b><span class="${cls(r.a.ch24)}">${fmt(r.a.ch24, 1)}%</span> / <span class="${cls(r.a.ch7d)}">${fmt(r.a.ch7d, 1)}%</span></b></div>
        <div class="kpi">7d range<b>${fmt(r.a.lo)}–${fmt(r.a.hi)}</b></div>
        <div class="kpi">RSI<b>${fmt(r.a.rsi, 0)}</b></div>
        <div class="kpi">Band low / high<b>${r.a.band ? fmt(r.a.band.lo) + ' / ' + fmt(r.a.band.up) : '–'}</b></div>
        ${r.pos ? `<div class="kpi">You own<b>${r.pos.shares.toLocaleString()}</b><span class="tsa-m">avg $${fmt(r.pos.avg)}</span></div>
        <div class="kpi">P/L<b class="${cls(r.pos.pnl)}">${fmt(r.pos.pnl, 1)}% · ${short(r.pos.profit)}</b></div>` : ''}
      </div>
      <div class="card"><b>Benefit</b>: ${esc(r.s.bonus ? r.s.bonus.description : 'none')} ${r.s.bonus ? `<span class="tsa-m">(${r.s.bonus.passive ? 'passive' : 'every ' + r.s.bonus.frequency + ' days'}, ${r.s.bonus.requirement.toLocaleString()} shares for the first block)</span>` : ''}
        ${nb && !nb.maxed ? `<br>Next block (#${nb.have + 1}): ${nb.need.toLocaleString()} more shares, ${short(nb.cost)}${nb.roi != null ? `, <b>${fmt(nb.roi, 1)}%/yr</b> return` : ''}` : ''}
        ${nb && nb.maxed ? '<br>Passive benefit active.' : ''}
        ${r.pos && r.pos.blocks ? `<br>You hold ${r.pos.blocks} block${r.pos.blocks > 1 ? 's' : ''}. <b>${r.pos.spare.toLocaleString()}</b> shares can be sold without losing one.` : ''}</div>
      <div class="card"><b>Trade helper</b> <span class="tsa-m">${ON_STOCK_PAGE ? 'Click Torn\'s amount box for this stock, then a button below. It only fills in the number: you press Torn\'s Buy / Sell yourself.' : 'Copies the share count. On the stock market page it can fill Torn\'s amount box directly.'}</span>
        <div class="row" style="margin-top:6px">
          Spend $<input id="tsa-spend" size="12" placeholder="e.g. 50m"> <button class="b" id="tsa-fill-spend">Fill shares</button>
          <button class="b" data-fill="${canBuy}">Max with wallet (${canBuy.toLocaleString()})</button>
          ${nb && !nb.maxed && nb.need ? `<button class="b" data-fill="${nb.need}">Next block (${nb.need.toLocaleString()})</button>` : ''}
          ${r.pos && (r.pos.spare ?? r.pos.shares) > 0 ? `<button class="b" data-fill="${r.pos.spare ?? r.pos.shares}">Sell spare, keep blocks (${(r.pos.spare ?? r.pos.shares).toLocaleString()})</button>
` : ''}
          ${r.pos ? `<button class="b" data-fill="${r.pos.shares}">All (${r.pos.shares.toLocaleString()})</button>` : ''}
        </div><div class="tsa-m" style="margin-top:4px">Wallet: ${money(wallet)} (from the API, refreshed every 5 min)</div></div>`;
  }

  function portfolioView(rows) {
    const own = rows.filter((r) => r.pos);
    const m = get(K.money, {});
    let value = 0, profit = 0, income = 0;
    own.forEach((r) => { value += r.pos.value; profit += r.pos.profit || 0; income += r.pos.incomePerDay || 0; });
    let html = `<div class="kpis">
      <div class="kpi">Portfolio value<b>${short(value)}</b></div>
      <div class="kpi">Unrealised P/L<b class="${cls(profit)}">${short(profit)}</b></div>
      <div class="kpi">Benefit income<b>${short(income)}/day</b><span class="tsa-m">${short(income * 365)}/yr</span></div>
      <div class="kpi">Wallet<b>${short(m.wallet)}</b></div>
      ${m.city && m.city.amount ? `<div class="kpi">City Bank<b>${short(m.city.amount)}</b><span class="tsa-m">until ${new Date(m.city.until * 1000).toLocaleDateString()}</span></div>` : ''}
    </div>`;
    if (!own.length) return html + '<div class="card tsa-m">You don\'t own any stocks yet.</div>';
    html += `<table><thead><tr><th class="l">Stock</th><th>Shares</th><th>Avg buy</th><th>Price</th><th>Value</th><th>P/L</th><th>Blocks</th><th class="hide-sm">Spare</th><th class="hide-sm">Income/day</th><th>Signal</th><th class="l">Advice</th></tr></thead><tbody>`;
    own.sort((a, b) => b.pos.value - a.pos.value).forEach((r) => {
      const advice = r.hint || (r.pos.blocks && /SELL|Sell/.test(r.a.signal) ? `Weak: you could sell up to ${r.pos.spare.toLocaleString()} spare shares and keep your blocks` : '');
      html += `<tr data-open="${r.s.id}" style="cursor:pointer"><td class="l"><b class="tsa-name">${esc(r.s.acronym)}</b>${r.pos.bonusReady ? ' <span class="tsa-y" title="Benefit ready to collect">●</span>' : ''}</td>
        <td>${r.pos.shares.toLocaleString()}</td><td>${fmt(r.pos.avg)}</td><td>${fmt(r.s.price)}</td><td>${short(r.pos.value)}</td>
        <td class="${cls(r.pos.pnl)}">${fmt(r.pos.pnl, 1)}% <span class="tsa-m">${short(r.pos.profit)}</span></td>
        <td>${r.pos.blocks ?? '–'}</td><td class="hide-sm">${r.pos.spare != null ? r.pos.spare.toLocaleString() : '–'}</td>
        <td class="hide-sm">${r.pos.incomePerDay ? short(r.pos.incomePerDay) : '–'}</td>
        <td class="${sigCls(r.a.signal)}">${r.a.signal}</td><td class="wrap">${esc(advice)}</td></tr>`;
    });
    return html + '</tbody></table><div class="tsa-m" style="padding:8px">● = benefit ready to collect. Spare = shares above your last full benefit block.</div>';
  }

  function roiView(rows) {
    const apr = bestBankApr();
    const wallet = get(K.money, {}).wallet || 0;
    const list = rows.filter((r) => r.nb && !r.nb.maxed).sort((a, b) => (b.nb.roi ?? -1) - (a.nb.roi ?? -1));
    const best = list.find((r) => r.nb.roi != null);
    const bestAfford = list.find((r) => r.nb.roi != null && r.nb.cost > 0 && r.nb.cost <= wallet);
    let html = `<div class="kpis">
      <div class="kpi">Best City Bank rate<b>${apr != null ? fmt(apr, 2) + '%' : '–'}</b><span class="tsa-m">APR, before merits</span></div>
      <div class="kpi">Best block ROI<b class="tsa-g">${best ? esc(best.s.acronym) + ' ' + fmt(best.nb.roi, 1) + '%' : '–'}</b></div>
      <div class="kpi">Best you can afford<b class="tsa-bl">${bestAfford ? esc(bestAfford.s.acronym) + ' ' + fmt(bestAfford.nb.roi, 1) + '%' : '–'}</b><span class="tsa-m">wallet ${short(wallet)}</span></div>
    </div>
    <table><thead><tr><th class="l">Stock</th><th class="l">Benefit</th><th>Every</th><th>Have</th><th>Shares to next</th><th>Cost</th><th>Value/day</th><th>ROI/yr</th><th class="hide-sm">vs bank</th><th></th></tr></thead><tbody>`;
    list.forEach((r) => {
      const nb = r.nb;
      const vs = nb.roi != null && apr != null ? nb.roi - apr : null;
      const mark = r === best ? 'tsa-g' : r === bestAfford ? 'tsa-bl' : '';
      html += `<tr><td class="l ${mark}" data-open="${r.s.id}" style="cursor:pointer"><b class="${mark ? '' : 'tsa-name'}">${esc(r.s.acronym)}</b></td>
        <td class="wrap">${esc(r.s.bonus.description)}</td><td>${r.s.bonus.passive ? 'passive' : r.s.bonus.frequency + 'd'}</td><td>${nb.have}</td>
        <td>${nb.need.toLocaleString()}</td><td class="${nb.cost <= wallet ? '' : 'tsa-m'}">${short(nb.cost)}</td>
        <td>${nb.perDay ? short(nb.perDay) : '–'}</td><td class="${mark}"><b>${nb.roi != null ? fmt(nb.roi, 1) + '%' : '–'}</b></td>
        <td class="hide-sm ${cls(vs)}">${vs != null ? (vs > 0 ? '+' : '') + fmt(vs, 1) : '–'}</td>
        <td><button class="b" data-fill="${nb.need}" title="Fill / copy share count">Fill</button></td></tr>`;
    });
    html += `</tbody></table><div class="tsa-m" style="padding:8px">ROI/yr = benefit value per day × 365 ÷ cost of that block at today's price. Item benefits are valued at
      Torn's market price, points at the cheapest points-market listing. Passive perks (discounts, upgrades) have no cash value and show –.
      Changes in the share price itself are not included.</div>`;
    return html;
  }

  function settingsView() {
    const st = S();
    const hidden = get(K.hidden, []);
    return `<div class="card"><div class="row" style="gap:14px">
      <label>Take-profit at <input id="tsa-tp" size="3" value="${esc(st.takeProfit)}">%</label>
      <label>Stop-loss at <input id="tsa-sl" size="3" value="${esc(st.stopLoss)}">%</label>
      <label><input type="checkbox" id="tsa-notify" ${st.notify ? 'checked' : ''}> Desktop alerts</label>
      <label><input type="checkbox" id="tsa-notify-w" ${st.notifyWatchOnly ? 'checked' : ''}> only for owned / ★ stocks</label>
      <label><input type="checkbox" id="tsa-compact" ${st.compact ? 'checked' : ''}> Compact table</label>
      </div>
      <p class="tsa-m">${IS_PDA ? 'Torn PDA detected: alerts show as a banner at the top of the page. ' : ''}Alerts fire for strong buy signals and for take-profit / stop-loss on stocks you own, at most once every 2 hours per stock. They are local browser notifications.</p>
      <p><b>Hide stocks</b> you never trade (they stay visible under the Hidden filter):</p>
      <div class="row">${Object.values(get(K.cache, {}).market || {}).sort((a, b) => a.acronym.localeCompare(b.acronym)).map((s) =>
        `<label style="min-width:70px"><input type="checkbox" data-hide="${s.id}" ${hidden.includes(s.id) ? 'checked' : ''}> <span class="tsa-name">${esc(s.acronym)}</span></label>`).join('')}</div>
      <p class="row"><button class="b" id="tsa-reset">Change API key</button><button class="b" id="tsa-clear">Clear price history</button><button class="b" id="tsa-tos-show">Show ToS</button></p></div>`;
  }

  function parseMoney(s) {
    const m = String(s).trim().toLowerCase().replace(/[$,\s]/g, '').match(/^([\d.]+)([kmb]?)$/);
    if (!m) return 0;
    return Number(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2]] || 1);
  }

  function wire() {
    const $ = (s) => panel.querySelector(s), $$ = (s) => panel.querySelectorAll(s);
    const on = (s, ev, fn) => { const el = $(s); if (el) el[ev] = fn; };
    $$('[data-tab]').forEach((b) => (b.onclick = () => { ui.tab = b.dataset.tab; ui.detail = null; render(); }));
    on('#tsa-refresh', 'onclick', () => poll(true));
    on('#tsa-close', 'onclick', () => { panel.style.display = 'none'; setS({ open: false }); badge(); });
    $$('th[data-k]').forEach((th) => (th.onclick = () => { const k = th.dataset.k; ui.sortDir = ui.sortKey === k ? -ui.sortDir : -1; ui.sortKey = k; render(); }));
    $$('[data-open]').forEach((el) => (el.onclick = (e) => { if (e.target.closest('[data-star],[data-fill]')) return; ui.detail = el.dataset.open; render(); }));
    $$('[data-star]').forEach((el) => (el.onclick = () => {
      const id = Number(el.dataset.star); const w = get(K.watch, []);
      set(K.watch, w.includes(id) ? w.filter((x) => x !== id) : w.concat(id)); render();
    }));
    $$('[data-fill]').forEach((el) => (el.onclick = (e) => { e.stopPropagation(); fillAmount(Number(el.dataset.fill)); }));
    $$('[data-range]').forEach((el) => (el.onclick = () => { ui.range = el.dataset.range; render(); }));
    on('#tsa-back', 'onclick', () => { ui.detail = null; render(); });
    on('#tsa-filter', 'onchange', (e) => { ui.filter = e.target.value; render(); });
    on('#tsa-search', 'oninput', (e) => { ui.search = e.target.value; render(); const s = $('#tsa-search'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } });
    on('#tsa-fill-spend', 'onclick', () => {
      const r = buildRows().find((x) => String(x.s.id) === String(ui.detail));
      const amt = parseMoney($('#tsa-spend').value);
      if (!r || !amt) { toast('Enter an amount, e.g. 50m or 1.5b'); return; }
      fillAmount(amt / r.s.price);
    });
    on('#tsa-tp', 'onchange', (e) => setS({ takeProfit: Number(e.target.value) || 10 }));
    on('#tsa-sl', 'onchange', (e) => setS({ stopLoss: Number(e.target.value) || 8 }));
    on('#tsa-notify', 'onchange', (e) => {
      setS({ notify: e.target.checked });
      if (e.target.checked && !IS_PDA && window.Notification) Notification.requestPermission();
    });
    on('#tsa-notify-w', 'onchange', (e) => setS({ notifyWatchOnly: e.target.checked }));
    on('#tsa-side', 'onchange', (e) => { setS({ btnSide: e.target.value }); place(); });
    on('#tsa-compact', 'onchange', (e) => { setS({ compact: e.target.checked }); place(); });
    $$('[data-hide]').forEach((el) => (el.onchange = () => {
      const id = Number(el.dataset.hide); const h = get(K.hidden, []);
      set(K.hidden, el.checked ? h.concat(id) : h.filter((x) => x !== id));
      badge();
    }));
    on('#tsa-reset', 'onclick', () => { set(K.tos, false); setKey(''); clearApiState(); render(); });
    on('#tsa-reset2', 'onclick', () => { set(K.tos, false); setKey(''); clearApiState(); render(); });
    on('#tsa-retry', 'onclick', () => { log('Manual retry requested'); clearApiState(); const c = get(K.cache, {}); c.err = null; set(K.cache, c); poll(true); });
    on('#tsa-clear', 'onclick', () => { set(K.hist, {}); set(K.backfill, {}); toast('History cleared, reloading from the API…'); poll(true); });
    on('#tsa-tos-show', 'onclick', () => { panel.innerHTML = header(get(K.cache, {})) + TOS_HTML.replace(/<p class="tsa-key-row">[\s\S]*?<\/p>/, ''); wire(); });
  }

  // Button badge: ▲ strong buys, ▼ sell alerts on stocks you own
  function badge() {
    if (!get(K.tos, false)) return;
    let buys = 0, sells = 0;
    const hidden = get(K.hidden, []);
    buildRows().forEach((r) => {
      if (r.a.signal === 'STRONG BUY' && !hidden.includes(r.s.id)) buys++;
      if (/^(Take profit|Stop-loss)/.test(r.hint)) sells++;
    });
    btn.textContent = `📈 Stock Advisor${buys ? '  ▲' + buys + ' buy' : ''}${sells ? '  ▼' + sells + ' sell alert' : ''}  ·  tap to ${panel.style.display === 'block' ? 'hide' : 'show'}`;
    btn.title = `${buys} strong buy signal(s), ${sells} sell alert(s) on your stocks`;
  }

  poll(false);
  setInterval(() => poll(false), POLL_MS);
  }
})();
