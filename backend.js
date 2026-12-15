// Drawn to You static backend. GitHub Pages serves the files; ntfy.sh carries
// the messages. Each phone keeps the board in localStorage. Sync data is
// AES-GCM encrypted with a key derived from the pair code.
(function () {
  // A test run can point at a local ntfy server; phones always use ntfy.sh.
  const NTFY = (localStorage.getItem('nchat-ntfy-test') || '').startsWith('http://127.0.0.1:') ? localStorage.getItem('nchat-ntfy-test') : 'https://ntfy.sh';
  const PEOPLE = { jacob: 'Jacob', pammy: 'Pammy' };
  const TILE_LABELS = ['Morning', 'Love', 'Tonight', 'Errands', 'Miss you', 'Remember', 'Laugh', 'Food', 'Plans', 'Home', 'Later', 'Us'];
  const NOTE_MAX = 180;
  const CHAT_MAX = 200;
  const CALL_TIMEOUT_MS = 45000;
  const TERMINAL_VISIBLE_MS = 120000;
  const LIVE = ['ringing', 'connecting', 'connected'];
  const TERMINAL = ['missed', 'declined', 'cancelled', 'ended'];
  const RANK = { ringing: 0, connecting: 1, connected: 2, missed: 3, declined: 3, cancelled: 3, ended: 3 };
  const CODE_RE = /^[A-Za-z0-9_-]{8,80}$/;
  const CHUNK = 3600;
  const HELLO_EVERY_MS = 15 * 60 * 1000;

  const BASE_PATH = location.pathname.replace(/[^/]*$/, '');
  const APP_URL = location.origin + BASE_PATH;
  const params = new URLSearchParams(location.search);
  let code = params.get('k') || '';
  if (CODE_RE.test(code)) localStorage.setItem('nchat-code', code);
  else code = localStorage.getItem('nchat-code') || '';
  if (!CODE_RE.test(code)) code = '';

  // ---------- virtual paths ----------
  // The app thinks in /p/<code>/... paths. The real URL is
  // <base>?k=<code>&me=<who>&go=<rest>#hash
  function vpath() {
    const go = new URLSearchParams(location.search).get('go') || '';
    return code ? '/p/' + code + '/' + go.replace(/^\/+/, '') : '/';
  }
  function realUrl(target) {
    const str = String(target);
    if (!str.startsWith('/p/')) return str;
    const u = new URL(str, location.origin);
    const m = u.pathname.match(/^\/p\/[^/]+\/?(.*)$/);
    const go = m ? m[1] : '';
    const cur = new URLSearchParams(location.search);
    const out = new URLSearchParams();
    if (cur.get('k')) out.set('k', cur.get('k'));
    const meParam = u.searchParams.get('me') || cur.get('me');
    if (meParam) out.set('me', meParam);
    if (go) out.set('go', go);
    u.searchParams.forEach((v, key) => { if (key !== 'me') out.set(key, v); });
    const qs = out.toString();
    return BASE_PATH + (qs ? '?' + qs : '') + u.hash;
  }
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  history.pushState = (s, t, url) => push(s, t, url == null ? url : realUrl(url));
  history.replaceState = (s, t, url) => replace(s, t, url == null ? url : realUrl(url));
  function clickUrl(go, who, extra) {
    const p = new URLSearchParams();
    p.set('me', who);
    if (go) p.set('go', go);
    if (extra) Object.entries(extra).forEach(([k, v]) => p.set(k, v));
    return APP_URL + '?' + p.toString();
  }

  // ---------- crypto / encoding ----------
  const enc = new TextEncoder();
  const dec = new TextDecoder();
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
    const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await out.arrayBuffer());
  }
  const canZip = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

  let key = null;
  let topics = null;
  const ready = (async () => {
    if (!code) return;
    const raw = await sha('nchat-key:' + code);
    key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const t = hex(await sha('nchat-topic:' + code)).slice(0, 22);
    topics = { sync: 'nc' + t + 's', jacob: 'nc' + t + 'j', pammy: 'nc' + t + 'p' };
  })();

  async function seal(obj) {
    let bytes = enc.encode(JSON.stringify(obj));
    let flag = 0;
    if (canZip) { bytes = await pipe(bytes, new CompressionStream('deflate-raw')); flag = 1; }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
    const all = new Uint8Array(13 + ct.length);
    all[0] = flag; all.set(iv, 1); all.set(ct, 13);
    return b64u(all);
  }
  async function open(text) {
    const all = unb64u(text);
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(1, 13) }, key, all.subarray(13)));
    const bytes = all[0] === 1 ? await pipe(pt, new DecompressionStream('deflate-raw')) : pt;
    return JSON.parse(dec.decode(bytes));
  }
  function rid(n = 6) { return b64u(crypto.getRandomValues(new Uint8Array(n))); }
  const DEV = sessionStorage.getItem('nchat-dev') || rid(4);
  sessionStorage.setItem('nchat-dev', DEV);

  async function sealedChunks(op) {
    const body = await seal(op);
    const id = rid(4);
    const n = Math.ceil(body.length / CHUNK) || 1;
    const out = [];
    for (let i = 0; i < n; i += 1) out.push('N1:' + id + ':' + i + ':' + n + ':' + body.slice(i * CHUNK, (i + 1) * CHUNK));
    return out;
  }

  // ---------- ntfy publish ----------
  const stats = { published: 0, received: 0, errors: 0 };
  async function post(url, body) {
    let last = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const res = await fetch(url, { method: 'POST', body });
        if (res.ok) { stats.published += 1; return res.json(); }
        last = new Error('Send failed (' + res.status + ')');
        stats.errors += 1;
        stats.lastError = res.status;
        if (res.status !== 429 && res.status < 500) break;
      } catch (e) { last = e; stats.errors += 1; stats.lastError = String(e.message || e); }
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
    throw last || new Error('Send failed');
  }
  async function publishRaw(topic, text) {
    return post(NTFY + '/' + topic, text);
  }
  async function publishOp(op) {
    await ready;
    op.dev = DEV;
    op.by = me();
    const parts = await sealedChunks(op);
    let last = null;
    for (const part of parts) last = await publishRaw(topics.sync, part);
    return last;
  }
  async function alert(recipient, msg) {
    await ready;
    const body = { topic: topics[recipient], ...msg };
    return post(NTFY + '/', JSON.stringify(body));
  }

  // ---------- board ----------
  function blankTiles() {
    return TILE_LABELS.map((label, i) => ({ id: i + 1, label, kind: null, text: '', ink: null, author: null, updatedAt: null }));
  }
  let board = null;
  let storeKey = '';
  function load() {
    storeKey = 'nchat-board:' + (topics ? topics.sync : 'none');
    try { board = JSON.parse(localStorage.getItem(storeKey) || 'null'); } catch { board = null; }
    if (!board || !Array.isArray(board.tiles) || board.tiles.length !== 12) board = { tiles: blankTiles(), messages: [], call: null, recent: [], lastId: '', lastHello: 0 };
    board.tiles.forEach((t, i) => { t.label = TILE_LABELS[i]; });
    board.messages = board.messages || [];
    board.recent = board.recent || [];
  }
  let saveTimer = null;
  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try { localStorage.setItem(storeKey, JSON.stringify(board)); } catch (e) { console.warn('save failed', e); }
    }, 50);
  }
  function changed() { save(); window.dispatchEvent(new Event('nchat:changed')); }

  let signalSeq = 0;
  let signals = [];
  function pushSignal(packet) {
    signalSeq += 1;
    signals.push({ seq: signalSeq, type: 'signal', ...packet });
    if (signals.length > 80) signals.splice(0, signals.length - 80);
  }

  function me() { return localStorage.getItem('nchat-me:' + code) || new URLSearchParams(location.search).get('me') || ''; }
  function otherOf(p) { return p === 'jacob' ? 'pammy' : p === 'pammy' ? 'jacob' : null; }
  function validPerson(p) { return PEOPLE[p] ? p : null; }
  function cleanText(input, max) {
    const text = String(input == null ? '' : input).replace(/\r\n?/g, '\n').trim();
    if (!text) return { error: 'Write something first.' };
    if ([...text].length > max) return { error: 'That is longer than ' + max + ' characters.' };
    return { text };
  }
  function presentTile(t) {
    return { id: t.id, label: t.label, kind: t.kind, text: t.kind === 'text' ? t.text : '', ink: t.kind === 'ink' ? t.ink : null, author: t.author, authorName: t.author ? PEOPLE[t.author] : null, updatedAt: t.updatedAt };
  }
  function publicCall(c) {
    if (!c) return null;
    return { id: c.id, from: c.from, to: c.to, fromName: PEOPLE[c.from] || null, toName: PEOPLE[c.to] || null, mode: c.mode, status: c.status, createdAt: c.createdAt, answeredAt: c.answeredAt || null, endedAt: c.endedAt || null };
  }
  function visibleCall(now = Date.now()) {
    const live = board.call;
    if (live && LIVE.includes(live.status)) return publicCall(live);
    const recent = board.recent[0];
    if (!recent || !recent.endedAt || !TERMINAL.includes(recent.status)) return null;
    const age = now - Date.parse(recent.endedAt);
    if (!Number.isFinite(age) || age < 0 || age > TERMINAL_VISIBLE_MS) return null;
    return publicCall(recent);
  }
  function addMessage(m) {
    if (board.messages.some((x) => x.id === m.id)) return false;
    board.messages.push(m);
    board.messages.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (board.messages.length > 200) board.messages.splice(0, board.messages.length - 200);
    return true;
  }
  function newer(a, b) { return Date.parse(a || 0) > Date.parse(b || 0); }
  function mergeTile(t) {
    const id = Number(t && t.id);
    const cur = board.tiles.find((x) => x.id === id);
    if (!cur || !t.updatedAt) return false;
    if (cur.updatedAt && !newer(t.updatedAt, cur.updatedAt)) return false;
    cur.kind = t.kind === 'ink' ? 'ink' : 'text';
    cur.text = cur.kind === 'text' ? String(t.text || '').slice(0, 400) : '';
    cur.ink = cur.kind === 'ink' ? t.ink : null;
    cur.author = validPerson(t.author);
    cur.updatedAt = t.updatedAt;
    return true;
  }
  function finishLocal(status, endedAt) {
    const c = board.call;
    if (!c) return null;
    c.status = status;
    c.endedAt = endedAt || new Date().toISOString();
    const snap = publicCall(c);
    board.recent = [snap, ...board.recent.filter((r) => r.id !== snap.id)].slice(0, 8);
    board.call = null;
    signals = [];
    return snap;
  }
  function callMeta(c) { return { id: c.id, from: c.from, to: c.to, mode: c.mode, status: c.status, createdAt: c.createdAt, answeredAt: c.answeredAt || null, endedAt: c.endedAt || null }; }

  function mergeCall(op, atIso) {
    const inc = op.call;
    if (!inc || !inc.id) return false;
    const self = me();
    if (board.recent.some((r) => r.id === inc.id)) return false;
    let live = board.call && board.call.id === inc.id ? board.call : null;
    if (!live) {
      if (TERMINAL.includes(inc.status)) {
        if (board.call && LIVE.includes(board.call.status)) return false;
        board.recent = [publicCall({ ...inc, endedAt: inc.endedAt || atIso })].concat(board.recent).slice(0, 8);
        return true;
      }
      if (board.call && LIVE.includes(board.call.status)) {
        // Both called at once: the earlier call wins.
        if (Date.parse(board.call.createdAt) <= Date.parse(inc.createdAt)) return false;
      }
      const age = Date.now() - Date.parse(inc.createdAt);
      if (inc.status === 'ringing' && age > CALL_TIMEOUT_MS + 5000) return false;
      board.call = { ...callMeta(inc), offer: null, answer: null, ice: { jacob: [], pammy: [] } };
      live = board.call;
    }
    if (op.offer && !live.offer) live.offer = op.offer;
    if (op.answer && !live.answer) {
      live.answer = op.answer;
      if (op.by !== self) pushSignal({ callId: live.id, from: op.by, signal: { kind: 'answer', sdp: op.answer } });
    }
    if (op.ice) {
      for (const person of ['jacob', 'pammy']) {
        const list = live.ice[person] || (live.ice[person] = []);
        for (const cand of op.ice[person] || []) {
          const s = JSON.stringify(cand);
          if (list.some((x) => JSON.stringify(x) === s)) continue;
          list.push(cand);
          if (person !== self) pushSignal({ callId: live.id, from: person, signal: { kind: 'ice', candidate: cand } });
        }
      }
    }
    live.answeredAt = live.answeredAt || inc.answeredAt || null;
    if (RANK[inc.status] > RANK[live.status]) {
      if (TERMINAL.includes(inc.status)) finishLocal(inc.status, inc.endedAt || atIso);
      else live.status = inc.status;
    }
    return true;
  }

  // ---------- incoming ----------
  const partial = new Map();
  let lastHelloReply = 0;
  async function onNtfy(msg) {
    if (!msg || msg.event !== 'message') return;
    stats.received += 1;
    board.lastId = msg.id;
    save();
    const atIso = new Date(msg.time * 1000).toISOString();
    if (msg.topic === topics.sync) {
      const m = /^N1:([A-Za-z0-9_-]+):(\d+):(\d+):(.*)$/s.exec(msg.message || '');
      if (!m) return;
      const [, id, i, n, data] = m;
      let entry = partial.get(id);
      if (!entry) { entry = { parts: new Array(Number(n)), got: 0, at: Date.now() }; partial.set(id, entry); }
      if (entry.parts[Number(i)] == null) { entry.parts[Number(i)] = data; entry.got += 1; }
      if (entry.got < Number(n)) return;
      partial.delete(id);
      let op;
      try { op = await open(entry.parts.join('')); } catch (e) { console.info('bad op', e.message); return; }
      applyOp(op, atIso);
      return;
    }
    // Alert topics double as the record for chat lines and typed notes.
    const recipient = msg.topic === topics.jacob ? 'jacob' : msg.topic === topics.pammy ? 'pammy' : null;
    if (!recipient || !msg.click) return;
    let u;
    try { u = new URL(msg.click); } catch { return; }
    const go = u.searchParams.get('go') || '';
    const author = otherOf(recipient);
    if (go === 'chat' && !u.searchParams.get('n')) {
      if (addMessage({ id: 'n' + msg.id, kind: 'text', author, text: String(msg.message || '').slice(0, 400), at: atIso })) changed();
      return;
    }
    const tm = /^tile\/(\d+)$/.exec(go);
    if (tm) {
      if (mergeTile({ id: Number(tm[1]), kind: 'text', text: msg.message || '', author, updatedAt: atIso })) changed();
    }
  }
  function digest() {
    const tiles = {};
    board.tiles.forEach((t) => { if (t.updatedAt) tiles[t.id] = t.updatedAt; });
    return { tiles, msgs: board.messages.map((m) => m.id) };
  }
  function applyOp(op, atIso) {
    let dirty = false;
    if (op.t === 'tile') dirty = mergeTile(op.tile);
    else if (op.t === 'msg') dirty = addMessage(op.m);
    else if (op.t === 'call') dirty = mergeCall(op, atIso);
    else if (op.t === 'fill') {
      for (const t of op.tiles || []) dirty = mergeTile(t) || dirty;
      for (const m of op.msgs || []) dirty = addMessage(m) || dirty;
    } else if (op.t === 'hello' && op.dev !== DEV && Date.now() - Date.parse(atIso) < 120000) {
      answerHello(op);
    }
    if (dirty) changed();
  }
  function answerHello(op) {
    const theirTiles = op.tiles || {};
    const theirMsgs = new Set(op.msgs || []);
    const tiles = board.tiles.filter((t) => t.updatedAt && (!theirTiles[t.id] || newer(t.updatedAt, theirTiles[t.id])));
    const msgs = board.messages.filter((m) => !theirMsgs.has(m.id));
    if (tiles.length || msgs.length) publishOp({ t: 'fill', tiles, msgs }).catch(() => {});
    // They have something we do not: ask them for it once.
    const mine = digest();
    const theyHaveMore = Object.entries(theirTiles).some(([id, at]) => !mine.tiles[id] || newer(at, mine.tiles[id]))
      || (op.msgs || []).some((id) => !mine.msgs.includes(id));
    if (theyHaveMore && !op.reply && Date.now() - lastHelloReply > 60000) {
      lastHelloReply = Date.now();
      publishOp({ t: 'hello', reply: true, ...mine }).catch(() => {});
    }
  }

  let es = null;
  let liveSince = 0;
  let connected = false;
  function connect() {
    if (!topics) return;
    if (es && es.readyState !== 2) return;
    const since = board.lastId || '12h';
    es = new EventSource(NTFY + '/' + [topics.sync, topics.jacob, topics.pammy].join(',') + '/sse?since=' + encodeURIComponent(since));
    es.onopen = () => {
      connected = true;
      liveSince = Date.now();
      window.dispatchEvent(new Event('nchat:changed'));
      setTimeout(() => {
        if (connected && Date.now() - (board.lastHello || 0) > HELLO_EVERY_MS) {
          board.lastHello = Date.now();
          save();
          publishOp({ t: 'hello', ...digest() }).catch(() => {});
        }
      }, 2500);
    };
    let queue = Promise.resolve();
    es.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      queue = queue.then(() => onNtfy(msg)).catch((e) => console.info('ntfy handler', e));
    };
    es.onerror = () => {
      connected = false;
      if (es.readyState === 2) setTimeout(connect, 3000);
    };
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (!es || es.readyState === 2)) connect();
  });

  // ---------- local API (same shapes as the old server) ----------
  let iceTimer = null;
  let icePending = null;
  function queueIcePublish(c, person, cand) {
    if (!icePending || icePending.id !== c.id) icePending = { id: c.id, ice: { jacob: [], pammy: [] } };
    icePending.ice[person].push(cand);
    if (iceTimer) return;
    iceTimer = setTimeout(() => {
      iceTimer = null;
      const pend = icePending; icePending = null;
      const live = board.call && board.call.id === pend.id ? board.call : null;
      if (!live) return;
      publishOp({ t: 'call', call: callMeta(live), ice: pend.ice }).catch(() => {});
    }, 250);
  }
  function expire() {
    const c = board.call;
    if (!c || c.status !== 'ringing') return;
    const age = Date.now() - Date.parse(c.createdAt);
    if (age > CALL_TIMEOUT_MS + 8000) { finishLocal('missed'); save(); }
  }
  function res(status, body) { return { status, body }; }

  async function finishAndShare(status, who) {
    const c = board.call;
    const snap = finishLocal(status);
    changed();
    publishOp({ t: 'call', call: { ...snap } }).catch(() => {});
    if (status === 'missed') {
      const m = { id: rid(), kind: 'missed-call', author: snap.from, mode: snap.mode, text: 'Missed call', at: new Date().toISOString() };
      addMessage(m); changed();
      publishOp({ t: 'msg', m }).catch(() => {});
      alert(snap.to, { title: 'Missed call', message: 'You missed a call from ' + PEOPLE[snap.from], click: clickUrl('chat', snap.to, { n: 'missed' }), tags: ['telephone_receiver'], priority: 4 }).catch(() => {});
    }
    if (status === 'cancelled' && who === snap.from) {
      alert(snap.to, { title: 'Call cancelled', message: PEOPLE[snap.from] + ' hung up', click: clickUrl('', snap.to, { n: 'cancel' }), priority: 3 }).catch(() => {});
    }
    return snap;
  }

  async function route(method, rest, url, body) {
    if (method === 'GET' && rest === '/api/config') {
      return res(200, {
        vapidPublicKey: '', noteMax: NOTE_MAX, chatMax: CHAT_MAX, callTimeoutMs: CALL_TIMEOUT_MS,
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }],
        people: [{ id: 'jacob', name: 'Jacob' }, { id: 'pammy', name: 'Pammy' }],
      });
    }
    if (method === 'GET' && rest === '/api/state') {
      expire();
      const since = Number(url.searchParams.get('since')) || 0;
      const who = url.searchParams.get('me');
      return res(200, {
        tiles: board.tiles.map(presentTile),
        messages: board.messages,
        call: visibleCall(),
        subscribers: { jacob: 1, pammy: 1 },
        serverTime: new Date().toISOString(),
        signalSeq,
        signals: signals.filter((s) => s.seq > since && s.from !== who),
        live: connected,
      });
    }
    const callGet = rest.match(/^\/api\/calls\/([A-Za-z0-9_-]+)$/);
    if (method === 'GET' && callGet) {
      const live = board.call && board.call.id === callGet[1] ? board.call : null;
      const found = live || board.recent.find((r) => r.id === callGet[1]);
      if (!found) return res(404, { error: 'That call is gone.' });
      return res(200, { call: publicCall(found), offer: live ? live.offer : null, ice: live ? (live.ice[live.from] || []) : [] });
    }
    if (method !== 'POST') return res(405, { error: 'Method not allowed.' });
    if (rest === '/api/push/subscribe' || rest === '/api/push/unsubscribe') return res(200, { ok: true, subscribers: { jacob: 1, pammy: 1 } });

    const tilePost = rest.match(/^\/api\/tiles\/(\d+)\/note$/);
    if (tilePost) {
      const id = Number(tilePost[1]);
      const author = validPerson(body.author);
      if (!author) return res(400, { error: 'Choose Jacob or Pammy.' });
      const tile = board.tiles.find((t) => t.id === id);
      if (!tile) return res(404, { error: 'Unknown tile.' });
      const to = otherOf(author);
      if (body.kind === 'ink') {
        const ink = body.ink;
        if (!ink || !Array.isArray(ink.strokes) || !ink.strokes.length) return res(400, { error: 'Draw something first.' });
        const next = { id, kind: 'ink', ink, text: '', author, updatedAt: new Date().toISOString() };
        try { await publishOp({ t: 'tile', tile: next }); } catch (e) { return res(503, { error: 'Not sent. Check your connection and try again.' }); }
        mergeTile(next); changed();
        alert(to, { title: PEOPLE[author] + ' wrote you something ✍️', message: 'A handwritten note', click: clickUrl('tile/' + id + '/replay', to), tags: ['love_letter'] }).catch(() => {});
        return res(200, { tile: presentTile(tile) });
      }
      const cleaned = cleanText(body.text, NOTE_MAX);
      if (cleaned.error) return res(400, { error: cleaned.error });
      let sent;
      try {
        sent = await alert(to, { title: PEOPLE[author] + ' left you a note', message: cleaned.text, click: clickUrl('tile/' + id, to), tags: ['memo'] });
      } catch (e) { return res(503, { error: 'Not sent. Check your connection and try again.' }); }
      mergeTile({ id, kind: 'text', text: cleaned.text, author, updatedAt: new Date(sent.time * 1000).toISOString() });
      changed();
      return res(200, { tile: presentTile(tile) });
    }

    if (rest === '/api/messages') {
      const author = validPerson(body.author);
      if (!author) return res(400, { error: 'Choose Jacob or Pammy.' });
      const cleaned = cleanText(body.text, CHAT_MAX);
      if (cleaned.error) return res(400, { error: cleaned.error });
      const to = otherOf(author);
      let sent;
      try {
        sent = await alert(to, { title: PEOPLE[author], message: cleaned.text, click: clickUrl('chat', to), tags: ['speech_balloon'] });
      } catch (e) { return res(503, { error: 'Not sent. Check your connection and try again.' }); }
      const message = { id: 'n' + sent.id, kind: 'text', author, text: cleaned.text, at: new Date(sent.time * 1000).toISOString() };
      addMessage(message); changed();
      return res(200, { message });
    }

    if (rest === '/api/calls') {
      const person = validPerson(body.person);
      const mode = body.mode === 'video' || body.mode === 'audio' ? body.mode : null;
      if (!person || !mode) return res(400, { error: 'Choose a voice or video call.' });
      if (typeof body.offer !== 'string' || body.offer.length < 20) return res(400, { error: 'The call offer was missing.' });
      expire();
      if (board.call && LIVE.includes(board.call.status)) return res(409, { error: 'A call is already in progress.' });
      const to = otherOf(person);
      board.call = { id: rid(), from: person, to, mode, status: 'ringing', createdAt: new Date().toISOString(), answeredAt: null, endedAt: null, offer: body.offer, answer: null, ice: { jacob: [], pammy: [] } };
      const c = board.call;
      try { await publishOp({ t: 'call', call: callMeta(c), offer: c.offer }); } catch (e) { board.call = null; return res(503, { error: 'Could not reach the call service. Check your connection.' }); }
      changed();
      const declineBody = (await sealedChunks({ t: 'call', dev: 'ntfy', by: to, call: { ...callMeta(c), status: 'declined', endedAt: null } }))[0];
      alert(to, {
        title: 'Incoming call from ' + PEOPLE[person],
        message: mode === 'video' ? 'Video call · tap to answer' : 'Voice call · tap to answer',
        click: clickUrl('call/' + c.id, to),
        priority: 5,
        tags: ['telephone_receiver'],
        actions: [
          { action: 'view', label: 'Answer', url: clickUrl('call/' + c.id, to, { answer: '1' }), clear: true },
          { action: 'http', label: 'Decline', url: NTFY + '/' + topics.sync, method: 'POST', body: declineBody, clear: true },
        ],
      }).catch(() => {});
      return res(200, { call: publicCall(c) });
    }

    const act = rest.match(/^\/api\/calls\/([A-Za-z0-9_-]+)\/(signal|answer|decline|hangup|connected|missed)$/);
    if (!act) return res(404, { error: 'Not found.' });
    const [, callId, action] = act;
    const person = validPerson(body.person);
    if (!person) return res(400, { error: 'Choose Jacob or Pammy.' });
    const live = board.call && board.call.id === callId ? board.call : null;
    if (!live) {
      const found = board.recent.find((r) => r.id === callId);
      if (action === 'answer' || action === 'signal' || action === 'connected') return res(409, { error: 'That call has ended.', call: found || null });
      return res(200, { ok: true, call: found || null });
    }
    if (person !== live.from && person !== live.to) return res(403, { error: 'You are not in this call.' });
    if (action === 'signal') {
      const s = body.signal || {};
      if (s.kind === 'answer') {
        if (person !== live.to) return res(400, { error: 'Answer was not accepted.' });
        live.answer = s.sdp;
        if (live.status === 'ringing') { live.status = 'connecting'; live.answeredAt = live.answeredAt || new Date().toISOString(); }
        changed();
        try { await publishOp({ t: 'call', call: callMeta(live), answer: s.sdp }); } catch (e) { return res(503, { error: 'Could not send the answer.' }); }
        return res(200, { ok: true });
      }
      if (s.kind === 'ice' && s.candidate) {
        const list = live.ice[person] || (live.ice[person] = []);
        const ser = JSON.stringify(s.candidate);
        if (!list.some((x) => JSON.stringify(x) === ser) && list.length < 40) {
          list.push(s.candidate);
          queueIcePublish(live, person, s.candidate);
        }
        return res(200, { ok: true });
      }
      if (s.kind === 'offer') return res(200, { ok: true });
      return res(400, { error: 'Unknown signal.' });
    }
    if (action === 'answer') {
      if (person !== live.to) return res(403, { error: 'Only the person being called can answer.' });
      if (!['ringing', 'connecting'].includes(live.status)) return res(409, { error: 'That call is not ringing.', call: publicCall(live) });
      live.answeredAt = live.answeredAt || new Date().toISOString();
      return res(200, { call: publicCall(live), offer: live.offer || null, ice: live.ice[live.from] || [] });
    }
    if (action === 'decline') {
      if (person !== live.to || live.status !== 'ringing') return res(409, { error: 'That call is not ringing.', call: publicCall(live) });
      return res(200, { ok: true, call: await finishAndShare('declined', person) });
    }
    if (action === 'missed') {
      if (person !== live.from) return res(403, { error: 'You are not in this call.' });
      if (live.status !== 'ringing') return res(200, { ok: true, call: publicCall(live) });
      const age = Date.now() - Date.parse(live.createdAt);
      if (age + 3000 < CALL_TIMEOUT_MS) return res(200, { ok: true, call: publicCall(live) });
      return res(200, { ok: true, call: await finishAndShare('missed', person) });
    }
    if (action === 'hangup') {
      if (live.status === 'ringing' && person === live.to) return res(200, { ok: true, call: await finishAndShare('declined', person) });
      const status = live.status === 'ringing' ? 'cancelled' : 'ended';
      return res(200, { ok: true, call: await finishAndShare(status, person) });
    }
    if (action === 'connected') {
      if (live.status !== 'connected') {
        live.status = 'connected';
        live.answeredAt = live.answeredAt || new Date().toISOString();
        changed();
        publishOp({ t: 'call', call: callMeta(live) }).catch(() => {});
      }
      return res(200, { call: publicCall(live) });
    }
    return res(404, { error: 'Not found.' });
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async function (input, init) {
    const raw = typeof input === 'string' ? input : (input && input.url) || '';
    const u = new URL(raw, location.origin);
    const m = u.origin === location.origin && u.pathname.match(/^\/p\/([A-Za-z0-9_-]+)(\/api\/.*)$/);
    if (!m) return realFetch(input, init);
    await started;
    if (m[1] !== code) return new Response(JSON.stringify({ error: 'This link does not open Drawn to You.' }), { status: 404 });
    const method = ((init && init.method) || 'GET').toUpperCase();
    let body = {};
    if (init && typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = {}; } }
    let out;
    try { out = await route(method, m[2], u, body); } catch (e) { out = res(500, { error: e.message || 'Something went wrong.' }); }
    return new Response(JSON.stringify(out.body), { status: out.status, headers: { 'Content-Type': 'application/json' } });
  };

  const started = (async () => {
    await ready;
    load();
    connect();
  })();

  window.NB = {
    code, vpath, realUrl, APP_URL, BASE_PATH,
    topics: () => topics,
    isLive: () => connected,
    stats,
    started,
    debug: () => ({ board, signals, connected, lastId: board && board.lastId }),
  };
})();
