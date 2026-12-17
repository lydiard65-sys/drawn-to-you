// Drawn to You live: shared sync.
// Transport: free public Nostr relays over WebSocket (publish + subscribe from the browser).
// ntfy.sh stopped accepting messages published from web pages on other sites on 16 Dec 2026
// (HTTP 403), so it is used only for the optional ntfy-app alert, attempted as a best effort.
// Keys, relay identity and tags are derived from the couple's pair code (?k=...).
// Payloads are deflated and AES-GCM encrypted with a key derived from the same code.
(function () {
  const RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'];
  const NTFY = 'https://ntfy.sh';
  const KIND_DRAW = 30078; // addressable (replaceable): relays keep the latest sent drawing
  const KIND_LIVE = 20078; // ephemeral: live stroke previews, not stored
  const CODE_RE = /^[A-Za-z0-9_-]{8,80}$/;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const params = new URLSearchParams(location.search);
  let code = params.get('k') || '';
  if (CODE_RE.test(code)) { try { localStorage.setItem('dty-live-code', code); } catch {} }
  else { try { code = localStorage.getItem('dty-live-code') || ''; } catch { code = ''; } }
  if (!CODE_RE.test(code)) code = '';

  function b64u(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unb64u(str) {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i);
    return out;
  }
  async function sha(text) { return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))); }
  function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''); }
  async function pipe(bytes, stream) {
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
  }
  const canZip = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

  let key = null;
  let sk = null;
  let pubkey = null;
  let dtag = null;
  let dtags = null; // drawings by jacob keep the original tag; drawings by pammy use tag + 'p'
  let sendAs = 'jacob';
  let recvFrom = 'jacob';
  const tagFor = (who) => (dtags ? dtags[who] : dtag);
  let topics = null;
  const ready = (async () => {
    if (!code) return;
    const raw = await sha('dty-live-key:' + code);
    key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    sk = await sha('dty-live-nostr-sk:' + code);
    dtag = 'dty' + hex(await sha('dty-live-topic:' + code)).slice(0, 22);
    dtags = { jacob: dtag, pammy: dtag + 'p' };
    topics = {
      data: dtag,
      alert: 'dl' + hex(await sha('dty-live-alert:' + code)).slice(0, 22),
    };
    if (window.nobleSecp) pubkey = hex(window.nobleSecp.schnorr.getPublicKey(sk));
  })();

  async function seal(obj) {
    let bytes = enc.encode(JSON.stringify(obj));
    let flag = 0;
    if (canZip) {
      const z = await pipe(bytes, new CompressionStream('deflate-raw'));
      if (z.length < bytes.length) { bytes = z; flag = 1; }
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
    const all = new Uint8Array(13 + ct.length);
    all[0] = flag; all.set(iv, 1); all.set(ct, 13);
    return b64u(all);
  }
  async function openSealed(text) {
    const all = unb64u(text);
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(1, 13) }, key, all.subarray(13)));
    const bytes = all[0] === 1 ? await pipe(pt, new DecompressionStream('deflate-raw')) : pt;
    return JSON.parse(dec.decode(bytes));
  }

  // ---------- Nostr relay pool ----------
  const pool = new Map(); // url -> { ws, open, queue: [], subs: Map, waiters: [] }
  let onState = null;
  function conn(url) {
    let c = pool.get(url);
    if (!c) { c = { url, ws: null, open: false, queue: [], subs: new Map(), retry: null, backoff: 1500 }; pool.set(url, c); }
    return c;
  }
  function anyOpen() { for (const c of pool.values()) if (c.open) return true; return false; }
  function stateChanged() { if (onState) onState(anyOpen()); }

  function connectRelay(url) {
    const c = conn(url);
    if (c.ws && (c.ws.readyState === 0 || c.ws.readyState === 1)) return;
    let ws;
    try { ws = new WebSocket(url); } catch { scheduleReconnect(c); return; }
    c.ws = ws;
    ws.onopen = () => {
      c.open = true; c.backoff = 1500;
      for (const m of c.queue.splice(0)) ws.send(m);
      for (const [id, filter] of c.subs) ws.send(JSON.stringify(['REQ', id, filter]));
      stateChanged();
    };
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (!Array.isArray(m)) return;
      if (m[0] === 'EVENT') handleEvent(m[2], c);
      else if (m[0] === 'EOSE') { const s = subState.get(m[1]); if (s) s.eose(c.url); }
      else if (m[0] === 'OK') { const w = pendingOk.get(m[1]); if (w) w(Boolean(m[2]), c.url); }
    };
    ws.onclose = () => { c.open = false; stateChanged(); scheduleReconnect(c); };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }
  function scheduleReconnect(c) {
    if (c.retry || document.hidden) return;
    c.retry = setTimeout(() => { c.retry = null; connectRelay(c.url); }, c.backoff);
    c.backoff = Math.min(c.backoff * 2, 20000);
  }
  function sendAll(msg) {
    const s = JSON.stringify(msg);
    let sent = 0;
    for (const url of RELAYS) {
      const c = conn(url);
      if (c.open) { c.ws.send(s); sent += 1; }
      else { if (msg[0] !== 'REQ') c.queue.push(s); connectRelay(url); }
    }
    return sent;
  }
  function openPool() { for (const url of RELAYS) connectRelay(url); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && code) openPool(); });
  window.addEventListener('online', () => { if (code) openPool(); });

  async function makeEvent(kind, obj) {
    const secp = window.nobleSecp;
    const ev = {
      pubkey,
      created_at: Math.floor(Date.now() / 1000),
      kind,
      tags: kind === KIND_DRAW ? [['d', tagFor(sendAs)]] : [['d', tagFor(sendAs)], ['expiration', String(Math.floor(Date.now() / 1000) + 120)]],
      content: await seal(obj),
    };
    const ser = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
    ev.id = hex(await sha(ser));
    const idBytes = await sha(ser);
    ev.sig = hex(secp.schnorr.sign(idBytes, sk));
    return ev;
  }

  const pendingOk = new Map();
  async function publishEvent(ev) {
    return new Promise((resolve, reject) => {
      let done = false, fails = 0;
      const finish = (ok) => { if (done) return; done = true; pendingOk.delete(ev.id); ok ? resolve(true) : reject(new Error('Send failed')); };
      pendingOk.set(ev.id, (ok) => { if (ok) finish(true); else if (++fails >= RELAYS.length) finish(false); });
      const s = JSON.stringify(['EVENT', ev]);
      for (const url of RELAYS) {
        const c = conn(url);
        if (c.open) c.ws.send(s);
        else { c.queue.push(s); connectRelay(url); }
      }
      // Give relays time to accept, including time to connect first.
      setTimeout(() => finish(anyOpen()), 6000);
    });
  }

  const seen = new Set();
  let onObj = null;
  async function handleEvent(ev) {
    if (!ev || !ev.id || seen.has(ev.id)) return;
    if (ev.pubkey !== pubkey) return;
    if (!(ev.tags || []).some((t) => t[0] === 'd' && t[1] === tagFor(recvFrom))) return;
    seen.add(ev.id);
    if (seen.size > 500) seen.delete(seen.values().next().value);
    let obj;
    try { obj = await openSealed(ev.content); } catch { return; }
    obj._id = ev.id;
    obj._time = (obj.at ? obj.at / 1000 : ev.created_at) + (obj.ms ? 0 : 0);
    obj._created = ev.created_at;
    const s = subState.get('latest');
    if (s && ev.kind === KIND_DRAW) s.events.push(obj);
    if (onObj) await onObj(obj);
  }

  const subState = new Map();
  // Latest stored drawing(s): ask relays for the addressable event and wait for EOSE.
  async function poll() {
    await ready;
    if (!pubkey) return [];
    openPool();
    const st = { events: [], eoses: new Set() };
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    st.eose = (url) => { st.eoses.add(url); if (st.eoses.size >= RELAYS.length) resolveDone(); };
    subState.set('latest', st);
    const filter = { kinds: [KIND_DRAW], authors: [pubkey], '#d': [tagFor(recvFrom)] };
    for (const url of RELAYS) conn(url).subs.set('latest', filter);
    sendAll(['REQ', 'latest', filter]);
    setTimeout(resolveDone, 7000);
    await done;
    for (const url of RELAYS) conn(url).subs.delete('latest');
    sendAll(['CLOSE', 'latest']);
    subState.delete('latest');
    return st.events.sort((a, b) => (a.at || a._created * 1000) - (b.at || b._created * 1000));
  }

  async function publish(obj) {
    await ready;
    if (!pubkey) throw new Error('No pair code');
    openPool();
    const ev = await makeEvent(obj.t === 'live' ? KIND_LIVE : KIND_DRAW, obj);
    if (obj.t === 'live') {
      // fire and forget for previews
      const s = JSON.stringify(['EVENT', ev]);
      for (const url of RELAYS) { const c = conn(url); if (c.open) c.ws.send(s); }
      return;
    }
    return publishEvent(ev);
  }

  async function subscribe(handler, stateHandler) {
    await ready;
    onObj = handler; onState = stateHandler || null;
    if (!pubkey) return;
    const filter = { kinds: [KIND_DRAW, KIND_LIVE], authors: [pubkey], '#d': [tagFor(recvFrom)], since: Math.floor(Date.now() / 1000) - 5 };
    for (const url of RELAYS) conn(url).subs.set('live', filter);
    openPool();
    sendAll(['REQ', 'live', filter]);
    stateChanged();
  }

  // Optional ntfy Android-app alert. ntfy.sh currently rejects publishes from web pages (403),
  // so this is best effort and never blocks sending the drawing.
  async function notify(title, message, click) {
    await ready;
    if (!topics) return false;
    try {
      const body = { topic: topics.alert, title, message, tags: ['heart'] };
      if (click) body.click = click;
      const res = await fetch(NTFY + '/', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain' } });
      return res.ok;
    } catch { return false; }
  }

  // ---------- drawing format ----------
  // Strokes: { c: colour, w: width as fraction of canvas width, p: [[x,y],...] 0..1 }
  function drawStrokes(ctx, strokes, W, H) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of strokes) {
      if (!s.p || !s.p.length) continue;
      ctx.strokeStyle = s.c;
      ctx.fillStyle = s.c;
      ctx.lineWidth = Math.max(1, s.w * W);
      if (s.p.length === 1) {
        ctx.beginPath();
        ctx.arc(s.p[0][0] * W, s.p[0][1] * H, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      ctx.beginPath();
      ctx.moveTo(s.p[0][0] * W, s.p[0][1] * H);
      for (let i = 1; i < s.p.length - 1; i += 1) {
        const mx = (s.p[i][0] + s.p[i + 1][0]) / 2 * W;
        const my = (s.p[i][1] + s.p[i + 1][1]) / 2 * H;
        ctx.quadraticCurveTo(s.p[i][0] * W, s.p[i][1] * H, mx, my);
      }
      const last = s.p[s.p.length - 1];
      ctx.lineTo(last[0] * W, last[1] * H);
      ctx.stroke();
    }
  }

  function heartStroke(cx, cy, size, aspect, colour, w) {
    const p = [];
    for (let i = 0; i <= 60; i += 1) {
      const t = (i / 60) * Math.PI * 2;
      const x = 16 * Math.pow(Math.sin(t), 3);
      const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
      p.push([r4(cx + (x / 17) * size * 0.5), r4(cy - (y / 17) * size * 0.5 * aspect + size * 0.05 * aspect)]);
    }
    return { c: colour, w, p };
  }
  const r4 = (v) => Math.round(v * 10000) / 10000;

  function registerSW() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => {});
  }

  window.DTYLive = { get code() { return code; }, setSendAs(w) { sendAs = w === 'pammy' ? 'pammy' : 'jacob'; }, setRecvFrom(w) { recvFrom = w === 'pammy' ? 'pammy' : 'jacob'; }, ready, topics: async () => { await ready; return topics; }, publish, notify, poll, subscribe, drawStrokes, heartStroke, r4, registerSW };
})();
