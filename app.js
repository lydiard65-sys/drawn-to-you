(function () {
  const PEOPLE = { jacob: 'Jacob', pammy: 'Pammy' };
  const NOTE_MAX = 180;
  const POLL_VISIBLE_MS = 1000;
  const POLL_HIDDEN_MS = 30000;
  const IOS_HINT = 'Tip: in Safari, tap Share, then Add to Home Screen, so Drawn to You opens like an app.';

  const code = window.NB ? NB.code : '';
  const storageKey = `nchat-me:${code}`;

  const bootEl = document.getElementById('boot');
  const appEl = document.getElementById('app');
  const chooserEl = document.getElementById('chooser');
  const gridEl = document.getElementById('grid');
  const messagesEl = document.getElementById('messages');
  const whoName = document.getElementById('who-name');
  const liveEl = document.getElementById('live');
  const iosHint = document.getElementById('ios-hint');
  const notifyBtn = document.getElementById('notify-btn');
  const notifyStatus = document.getElementById('notify-status');
  const tabTiles = document.getElementById('tab-tiles');
  const tabChat = document.getElementById('tab-chat');
  const viewTiles = document.getElementById('view-tiles');
  const viewChat = document.getElementById('view-chat');
  const sheet = document.getElementById('sheet');
  const noteInput = document.getElementById('note');
  const noteCount = document.getElementById('note-count');
  const sheetTitle = document.getElementById('sheet-title');
  const sheetMeta = document.getElementById('sheet-meta');
  const latestText = document.getElementById('latest-text');
  const replayCanvas = document.getElementById('replay-canvas');
  const replayBtn = document.getElementById('replay-btn');
  const typePanel = document.getElementById('type-panel');
  const drawPanel = document.getElementById('draw-panel');
  const inkCanvas = document.getElementById('ink-canvas');
  const sheetError = document.getElementById('sheet-error');
  const saveBtn = document.getElementById('save-note');
  const chatInput = document.getElementById('chat-input');

  let me = null;
  let state = { tiles: [], messages: [], call: null, subscribers: { jacob: 0, pammy: 0 } };
  let config = { iceServers: [], callTimeoutMs: 45000, vapidPublicKey: '' };
  let calls = null;
  let recorder = null;
  let mode = 'type';
  let openTileId = null;
  let chatSig = '';
  let since = 0;
  let pollTimer = null;
  let pollInFlight = false;
  let replayStop = null;
  let booted = false;
  let starting = false;

  window.__nchat = { code };

  function otherId() { return me === 'jacob' ? 'pammy' : 'jacob'; }
  function countChars(value) { return [...value].length; }

  function formatWhen(iso) {
    if (!iso) return '';
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return '';
    const seconds = Math.max(0, (Date.now() - then) / 1000);
    if (seconds < 20) return 'just now';
    if (seconds < 60) return `${Math.floor(seconds)}s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function isIos() {
    const ua = navigator.userAgent;
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  }

  function isStandalone() {
    return window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  }

  function parseRoute() {
    const path = NB.vpath();
    const params = new URLSearchParams(location.search);
    const base = `/p/${code}`;
    if (path === `${base}/chat` || path === `${base}/chat/`) {
      return { view: 'chat' };
    }
    const call = path.match(/\/call\/([A-Za-z0-9_-]+)\/?$/);
    if (call) return { view: 'call', callId: call[1], answer: params.get('answer') === '1' };
    const replay = path.match(/\/tile\/(\d+)\/replay\/?$/);
    if (replay) return { view: 'tiles', tile: Number(replay[1]), replay: true };
    const tile = path.match(/\/tile\/(\d+)\/?$/);
    if (tile) return { view: 'tiles', tile: Number(tile[1]), replay: params.get('replay') === '1' };
    return { view: 'tiles' };
  }

  function setLive(on) {
    liveEl.textContent = on ? 'Live' : 'Reconnecting…';
    liveEl.classList.toggle('live-on', on);
  }

  async function api(path, options) {
    const res = await fetch(`/p/${code}${path}`, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message = res.status === 404 ? 'This link does not open Drawn to You.' : (data.error || 'Request failed.');
      const error = new Error(message);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  function showChooser() {
    bootEl.hidden = true;
    appEl.hidden = true;
    chooserEl.hidden = false;
  }

  function resolveMe() {
    const params = new URLSearchParams(location.search);
    const fromUrl = (params.get('me') || '').toLowerCase();
    if (PEOPLE[fromUrl]) {
      localStorage.setItem(storageKey, fromUrl);
      return fromUrl;
    }
    const stored = localStorage.getItem(storageKey);
    return PEOPLE[stored] ? stored : null;
  }

  function renderWho() {
    whoName.textContent = PEOPLE[me];
    const other = otherId();
    notifyStatus.textContent = `${PEOPLE[other]} gets alerts in the ntfy app.`;
  }

  let setupOpen = false;
  function renderNotify() {
    notifyBtn.hidden = false;
    notifyBtn.textContent = setupOpen ? 'Hide alert setup' : 'Lock-screen alerts';
    const topics = NB.topics();
    if (setupOpen && topics && me) {
      const topic = topics[me];
      iosHint.hidden = false;
      iosHint.innerHTML = '';
      const lines = [
        'Alerts for notes, chat and calls come through the free ntfy app (no account needed).',
        `1. Install "ntfy" from the ${isIos() ? 'App Store' : 'Play Store'}.`,
        '2. In ntfy, tap + (Subscribe to topic), keep the server as ntfy.sh, and enter this topic:',
      ];
      lines.forEach((text) => { const p = document.createElement('p'); p.textContent = text; iosHint.append(p); });
      const codeEl = document.createElement('code');
      codeEl.id = 'ntfy-topic';
      codeEl.textContent = topic;
      codeEl.style.userSelect = 'all';
      codeEl.style.webkitUserSelect = 'all';
      codeEl.style.wordBreak = 'break-all';
      codeEl.style.fontSize = '17px';
      iosHint.append(codeEl);
      const row = document.createElement('p');
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = 'Copy topic';
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(topic); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select the topic above and copy it'; }
      });
      row.append(copy);
      iosHint.append(row);
      const tail = [
        '3. Allow notifications for ntfy when it asks.',
        isIos()
          ? 'On iPhone, tapping an alert opens Drawn to You in Safari. Open your Drawn to You link in Safari once so it knows who you are.'
          : 'On Android, tapping an alert opens Drawn to You in Chrome.',
        'Only the other person sends to your topic. Keep it private.',
      ];
      tail.forEach((text) => { const p = document.createElement('p'); p.textContent = text; iosHint.append(p); });
    } else if (isIos() && !isStandalone()) {
      iosHint.hidden = false;
      iosHint.textContent = IOS_HINT;
    } else {
      iosHint.hidden = true;
    }
  }

  function renderGrid() {
    gridEl.replaceChildren();
    for (const tile of state.tiles) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tile';
      button.dataset.tileId = String(tile.id);
      const label = document.createElement('p');
      label.className = 'tile-label';
      label.textContent = tile.label;
      button.append(label);
      if (tile.kind === 'ink' && tile.ink) {
        const canvas = document.createElement('canvas');
        canvas.className = 'tile-ink';
        canvas.dataset.tileId = String(tile.id);
        button.append(canvas);
      } else if (tile.kind === 'text' && tile.text) {
        const text = document.createElement('p');
        text.className = 'tile-text';
        text.textContent = tile.text;
        button.append(text);
      } else {
        const empty = document.createElement('p');
        empty.className = 'tile-empty';
        empty.textContent = 'Tap to write';
        button.append(empty);
      }
      const meta = document.createElement('p');
      meta.className = 'tile-meta';
      meta.textContent = tile.authorName ? `${tile.authorName} · ${formatWhen(tile.updatedAt)}` : '';
      button.append(meta);
      const described = tile.kind === 'ink'
        ? `Handwritten note from ${tile.authorName || 'someone'}`
        : (tile.text || 'Empty');
      button.setAttribute('aria-label', `${tile.label}. ${described}. ${meta.textContent}`.trim());
      button.addEventListener('click', () => {
        history.pushState({ tile: tile.id }, '', `/p/${code}/tile/${tile.id}`);
        openTile(tile.id, { replay: false });
      });
      gridEl.append(button);
    }
    requestAnimationFrame(() => {
      gridEl.querySelectorAll('canvas.tile-ink').forEach((canvas) => {
        const tile = state.tiles.find((item) => String(item.id) === canvas.dataset.tileId);
        if (tile && tile.ink) Ink.drawInk(canvas, tile.ink);
      });
    });
  }

  function renderChat(forceScroll) {
    const sig = state.messages.map((message) => message.id).join(',');
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
    if (sig !== chatSig) {
      chatSig = sig;
      if (!state.messages.length) {
        const empty = document.createElement('p');
        empty.className = 'empty-chat';
        empty.textContent = 'No messages yet. Say hello.';
        messagesEl.replaceChildren(empty);
      } else {
        messagesEl.replaceChildren(...state.messages.map(renderMessage));
      }
      if (nearBottom || forceScroll) messagesEl.scrollTop = messagesEl.scrollHeight;
    } else if (forceScroll) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    if (forceScroll) {
      requestAnimationFrame(() => { messagesEl.scrollTop = messagesEl.scrollHeight; });
    }
  }

  function renderMessage(message) {
    if (message.kind === 'missed-call') {
      const line = document.createElement('p');
      line.className = 'msg msg-system';
      line.dataset.id = message.id;
      const name = PEOPLE[message.author] || 'Someone';
      line.textContent = `Missed call from ${name}`;
      return line;
    }
    const mine = message.author === me;
    const article = document.createElement('article');
    article.className = `msg ${mine ? 'mine' : 'theirs'}`;
    article.dataset.id = message.id;
    const body = document.createElement('p');
    body.className = 'msg-body';
    body.textContent = message.text;
    const meta = document.createElement('p');
    meta.className = 'msg-meta';
    meta.textContent = `${PEOPLE[message.author] || ''} · ${formatWhen(message.at)}`;
    article.append(body, meta);
    return article;
  }

  function showView(name) {
    viewTiles.hidden = name !== 'tiles';
    viewChat.hidden = name !== 'chat';
    tabTiles.setAttribute('aria-selected', name === 'tiles' ? 'true' : 'false');
    tabChat.setAttribute('aria-selected', name === 'chat' ? 'true' : 'false');
  }

  function applyState(next) {
    const tilesChanged = JSON.stringify(state.tiles) !== JSON.stringify(next.tiles);
    const messagesChanged = JSON.stringify(state.messages) !== JSON.stringify(next.messages);
    state = {
      tiles: next.tiles || [],
      messages: next.messages || [],
      call: next.call || null,
      subscribers: next.subscribers || { jacob: 0, pammy: 0 },
    };
    if (tilesChanged) renderGrid();
    if (messagesChanged || !chatSig) renderChat(parseRoute().view === 'chat');
    renderWho();
    if (calls) calls.onServerCall(state.call);
    if (openTileId && tilesChanged) refreshOpenTile();
  }

  function setMode(next) {
    mode = next;
    document.getElementById('mode-type').setAttribute('aria-pressed', next === 'type' ? 'true' : 'false');
    document.getElementById('mode-draw').setAttribute('aria-pressed', next === 'draw' ? 'true' : 'false');
    typePanel.hidden = next !== 'type';
    drawPanel.hidden = next !== 'draw';
    if (next === 'draw' && !recorder) {
      requestAnimationFrame(() => {
        recorder = Ink.attach(inkCanvas);
        inkCanvas.dataset.ready = '1';
      });
    } else if (next !== 'draw') {
      delete inkCanvas.dataset.ready;
    }
  }

  function stopReplay() {
    if (replayStop) replayStop();
    replayStop = null;
  }

  function startReplay(force) {
    const tile = state.tiles.find((item) => item.id === openTileId);
    if (!tile || !tile.ink) return;
    stopReplay();
    replayCanvas.hidden = false;
    replayBtn.hidden = false;
    requestAnimationFrame(() => {
      replayStop = Ink.replay(replayCanvas, tile.ink, { force: Boolean(force) });
    });
  }

  function refreshOpenTile() {
    const tile = state.tiles.find((item) => item.id === openTileId);
    if (!tile || sheet.hidden) return;
    sheetMeta.textContent = tile.authorName
      ? `${tile.authorName} · ${formatWhen(tile.updatedAt)}. Saving replaces what is on this tile.`
      : 'Nothing here yet. Saving replaces what is on this tile.';
    if (tile.kind === 'text' && tile.text) {
      latestText.hidden = false;
      latestText.textContent = tile.text;
    }
  }

  function openTile(id, options) {
    const tile = state.tiles.find((item) => item.id === id);
    if (!tile) return;
    openTileId = id;
    sheet.hidden = false;
    sheetTitle.textContent = tile.label;
    sheetError.textContent = '';
    noteInput.value = tile.kind === 'text' ? tile.text : '';
    noteCount.textContent = `${countChars(noteInput.value)} / ${NOTE_MAX}`;
    latestText.hidden = true;
    latestText.textContent = '';
    replayCanvas.hidden = true;
    replayBtn.hidden = true;
    stopReplay();
    if (recorder) {
      recorder.destroy();
      recorder = null;
    }
    delete inkCanvas.dataset.ready;
    const view = Ink && inkCanvas.getContext('2d');
    if (view) view.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
    if (tile.kind === 'ink' && tile.ink) {
      replayCanvas.hidden = false;
      replayBtn.hidden = false;
      requestAnimationFrame(() => {
        if (options && options.replay) startReplay(false);
        else Ink.drawInk(replayCanvas, tile.ink);
      });
    } else if (tile.kind === 'text' && tile.text) {
      latestText.hidden = false;
      latestText.textContent = tile.text;
    }
    sheetMeta.textContent = tile.authorName
      ? `${tile.authorName} · ${formatWhen(tile.updatedAt)}. Saving replaces what is on this tile.`
      : 'Saving replaces what is on this tile.';
    setMode(tile.kind === 'ink' && !(options && options.preferType) ? 'draw' : 'type');
    if (mode === 'type') noteInput.focus();
  }

  function closeSheet(skipHistory) {
    sheet.hidden = true;
    openTileId = null;
    stopReplay();
    if (recorder) {
      recorder.destroy();
      recorder = null;
    }
    delete inkCanvas.dataset.ready;
    if (!skipHistory && /\/tile\//.test(NB.vpath())) {
      history.pushState({}, '', `/p/${code}/`);
    }
  }

  async function saveTile() {
    const tile = state.tiles.find((item) => item.id === openTileId);
    if (!tile) return;
    saveBtn.disabled = true;
    sheetError.textContent = '';
    try {
      let body;
      if (mode === 'draw') {
        const ink = recorder ? recorder.getInk() : { strokes: [] };
        body = { author: me, kind: 'ink', ink };
      } else {
        body = { author: me, kind: 'text', text: noteInput.value };
      }
      await api(`/api/tiles/${tile.id}/note`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      closeSheet(false);
      pollOnce();
    } catch (err) {
      sheetError.textContent = err.message;
    } finally {
      saveBtn.disabled = false;
    }
  }

  async function sendChat(event) {
    event.preventDefault();
    const text = chatInput.value;
    if (!text.trim()) return;
    chatInput.disabled = true;
    try {
      await api('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author: me, text }),
      });
      chatInput.value = '';
      pollOnce();
    } catch (err) {
      notifyStatus.textContent = err.message;
    } finally {
      chatInput.disabled = false;
      chatInput.focus();
    }
  }

  function handleRoute() {
    const route = parseRoute();
    if (route.view === 'chat') {
      showView('chat');
      closeSheet(true);
      renderChat(true);
      return;
    }
    if (route.view === 'call') {
      showView('tiles');
      closeSheet(true);
      if (calls) calls.openRoute(route);
      return;
    }
    showView('tiles');
    if (route.tile) openTile(route.tile, { replay: route.replay });
    else closeSheet(true);
  }

  function pollDelay() {
    return document.hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS;
  }

  async function pollOnce() {
    if (!booted || pollInFlight) return;
    pollInFlight = true;
    try {
      const data = await api(`/api/state?since=${since}&me=${encodeURIComponent(me || '')}`);
      const signals = data.signals || [];
      if (typeof data.signalSeq === 'number') since = data.signalSeq;
      setLive(data.live !== false);
      applyState(data);
      if (calls) {
        for (const signal of signals) calls.onSocket(signal);
      }
    } catch {
      setLive(false);
    } finally {
      pollInFlight = false;
    }
  }

  function schedulePoll() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      await pollOnce();
      if (booted) schedulePoll();
    }, pollDelay());
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }

  let pushTask = null;
  function subscribePush() {
    if (!pushTask) pushTask = subscribePushOnce().finally(() => { pushTask = null; });
    return pushTask;
  }

  async function subscribePushOnce() {
    const reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(config.vapidPublicKey),
      });
    }
    const res = await fetch(`/p/${code}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ person: me, subscription: sub.toJSON() }),
      keepalive: true,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Notifications could not be saved.');
    }
    renderNotify();
    renderWho();
    window.__nchat = window.__nchat || {};
    window.__nchat.subscribe = subscribePush;
    window.__nchat.resubscribe = async () => {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (existing) await existing.unsubscribe();
      await subscribePush();
    };
  }

  async function enableNotifications() {
    setupOpen = !setupOpen;
    renderNotify();
  }

  async function refreshIce() {
    const next = await api('/api/config');
    config = next;
    return config.iceServers;
  }

  function bind() {
    document.getElementById('who-switch').addEventListener('click', () => {
      if (calls) calls.hangup();
      localStorage.removeItem(storageKey);
      me = null;
      showChooser();
    });
    chooserEl.querySelectorAll('[data-person]').forEach((button) => {
      button.addEventListener('click', () => {
        me = button.dataset.person;
        localStorage.setItem(storageKey, me);
        chooserEl.hidden = true;
        start();
      });
    });
    tabTiles.addEventListener('click', () => {
      history.pushState({}, '', `/p/${code}/`);
      handleRoute();
    });
    tabChat.addEventListener('click', () => {
      history.pushState({}, '', `/p/${code}/chat#latest`);
      handleRoute();
    });
    document.getElementById('composer').addEventListener('submit', sendChat);
    notifyBtn.addEventListener('click', enableNotifications);
    document.getElementById('mode-type').addEventListener('click', () => setMode('type'));
    document.getElementById('mode-draw').addEventListener('click', () => setMode('draw'));
    document.getElementById('ink-clear').addEventListener('click', () => { if (recorder) recorder.clear(); });
    document.getElementById('sheet-close').addEventListener('click', () => closeSheet(false));
    document.getElementById('sheet-backdrop').addEventListener('click', () => closeSheet(false));
    saveBtn.addEventListener('click', saveTile);
    replayBtn.addEventListener('click', () => startReplay(true));
    noteInput.addEventListener('input', () => {
      noteCount.textContent = `${countChars(noteInput.value)} / ${NOTE_MAX}`;
    });
    window.addEventListener('popstate', handleRoute);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !sheet.hidden) closeSheet(false);
    });
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data && event.data.type === 'navigate' && event.data.url) {
          const next = new URL(event.data.url);
          if (next.origin === location.origin) {
            history.pushState({}, '', next.pathname + next.search + next.hash);
            handleRoute();
          }
        }
      });
    }
    setInterval(() => { if (state.tiles.length) renderGrid(); }, 30000);
    document.addEventListener('visibilitychange', () => {
      if (!booted) return;
      if (!document.hidden) pollOnce();
      schedulePoll();
    });
  }

  async function start() {
    if (booted) {
      chooserEl.hidden = true;
      appEl.hidden = false;
      bootEl.hidden = true;
      renderWho();
      renderNotify();
      return;
    }
    if (starting) return;
    starting = true;
    bootEl.hidden = false;
    appEl.hidden = true;
    chooserEl.hidden = true;
    try {
      const [nextConfig, nextState] = await Promise.all([
        api('/api/config'),
        api(`/api/state?since=0&me=${encodeURIComponent(me)}`),
      ]);
      config = nextConfig;
      calls = NCall.mount({
        code,
        getMe: () => me,
        otherName: () => PEOPLE[otherId()],
        myName: () => PEOPLE[me],
        getIceServers: () => config.iceServers || [],
        refreshIce,
        timeoutMs: config.callTimeoutMs,
      });
      const signals = nextState.signals || [];
      if (typeof nextState.signalSeq === 'number') since = nextState.signalSeq;
      applyState(nextState);
      for (const signal of signals) calls.onSocket(signal);
      setLive(true);
      renderNotify();
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => {});
      }
      window.addEventListener('nchat:changed', () => { if (booted) pollOnce(); });
      appEl.hidden = false;
      bootEl.hidden = true;
      booted = true;
      schedulePoll();
      handleRoute();
      history.scrollRestoration = 'manual';
    } catch (err) {
      bootEl.hidden = false;
      bootEl.textContent = err.message || 'Drawn to You could not open.';
    } finally {
      starting = false;
    }
  }

  bind();
  if (!code) {
    bootEl.textContent = 'Open Drawn to You from your private link.';
  } else {
    me = resolveMe();
    if (!me) showChooser();
    else start();
  }
})();
