(function () {
  function mount(opts) {
    const layer = document.getElementById('call-layer');
    const picker = document.getElementById('call-picker');
    const remoteVideo = document.getElementById('remote-video');
    const localVideo = document.getElementById('local-video');
    const remoteAudio = document.getElementById('remote-audio');
    const title = document.getElementById('call-title');
    const status = document.getElementById('call-status');
    const errorEl = document.getElementById('call-error');
    const avatar = document.getElementById('call-avatar');
    const answerBtn = document.getElementById('call-answer');
    const declineBtn = document.getElementById('call-decline');
    const muteBtn = document.getElementById('call-mute');
    const cameraBtn = document.getElementById('call-camera');
    const hangupBtn = document.getElementById('call-hangup');
    const closeBtn = document.getElementById('call-close');
    const voiceBtn = document.getElementById('ncall-voice');
    const videoBtn = document.getElementById('ncall-video');
    const cancelBtn = document.getElementById('ncall-cancel');
    const pickerSub = document.getElementById('picker-sub');
    const callBtn = document.getElementById('call-btn');

    let phase = 'idle';
    let mode = 'audio';
    let callId = null;
    let currentCall = null;
    let pc = null;
    let localStream = null;
    let muted = false;
    let cameraOn = true;
    let pendingIce = [];
    let seenIce = new Set();
    let earlyIce = [];
    let ringTimer = null;
    let audioCtx = null;
    let statsTimer = null;
    let bytesReceived = 0;
    let lastError = '';
    let answering = false;
    let ending = false;
    let toldConnected = false;
    let applyingAnswer = false;
    let missPosted = false;
    const pageStarted = Date.now();
    const dismissKey = `nchat-dismissed:${opts.code}`;
    const dismissed = new Set();
    try {
      const saved = JSON.parse(sessionStorage.getItem(dismissKey) || '[]');
      if (Array.isArray(saved)) saved.slice(-20).forEach((id) => dismissed.add(id));
    } catch { /* private mode */ }

    function rememberDismissed(id) {
      if (!id) return;
      dismissed.add(id);
      try { sessionStorage.setItem(dismissKey, JSON.stringify([...dismissed].slice(-20))); } catch { /* ignore */ }
    }

    function endedDuringThisVisit(call) {
      const ended = Date.parse(call && call.endedAt);
      return Number.isFinite(ended) && ended >= pageStarted;
    }

    function me() { return opts.getMe(); }
    function otherName() { return opts.otherName(); }

    function publish() {
      const audio = localStream && localStream.getAudioTracks()[0];
      const video = localStream && localStream.getVideoTracks()[0];
      window.__nchat = window.__nchat || {};
      window.__nchat.call = {
        phase,
        mode,
        callId,
        muted,
        cameraOn,
        audioEnabled: audio ? audio.enabled : null,
        videoEnabled: video ? video.enabled : null,
        connectionState: pc ? pc.connectionState : null,
        iceConnectionState: pc ? pc.iceConnectionState : null,
        signalingState: pc ? pc.signalingState : null,
        bytesReceived,
        error: lastError,
        candidates: earlyIce.length,
      };
    }

    async function post(path, body) {
      const res = await fetch(`/p/${opts.code}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const error = new Error(data.error || 'Call request failed.');
        error.status = res.status;
        error.data = data;
        throw error;
      }
      return data;
    }

    function setTheme(color) {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', color);
    }

    function stopRing() {
      if (ringTimer) clearInterval(ringTimer);
      ringTimer = null;
      if (navigator.vibrate) {
        try { navigator.vibrate(0); } catch { /* ignore */ }
      }
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
    }

    function startRing() {
      stopRing();
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) {
          audioCtx = new Ctx();
          const beep = () => {
            if (!audioCtx) return;
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.type = 'sine';
            osc.frequency.value = phase === 'outgoing' ? 392 : 466;
            gain.gain.setValueAtTime(0.0001, audioCtx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.04, audioCtx.currentTime + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.28);
            osc.connect(gain).connect(audioCtx.destination);
            osc.start();
            osc.stop(audioCtx.currentTime + 0.3);
          };
          beep();
          ringTimer = setInterval(beep, phase === 'outgoing' ? 1400 : 900);
        }
      } catch { /* ringing is best-effort when the page is open */ }
      try {
        if (navigator.vibrate) navigator.vibrate([300, 120, 300, 120, 300, 400]);
      } catch { /* ignore */ }
    }

    function stopStats() {
      if (statsTimer) clearInterval(statsTimer);
      statsTimer = null;
    }

    function startStats() {
      stopStats();
      statsTimer = setInterval(async () => {
        if (!pc) return;
        try {
          const stats = await pc.getStats();
          let bytes = 0;
          stats.forEach((report) => {
            if (report.type === 'inbound-rtp') bytes += report.bytesReceived || 0;
          });
          bytesReceived = bytes;
          publish();
        } catch { /* ignore */ }
      }, 400);
    }

    function closePeer() {
      stopStats();
      if (localStream) {
        localStream.getTracks().forEach((track) => track.stop());
        localStream = null;
      }
      if (pc) {
        try { pc.ontrack = null; pc.onicecandidate = null; pc.close(); } catch { /* ignore */ }
        pc = null;
      }
      remoteVideo.srcObject = null;
      localVideo.srcObject = null;
      remoteAudio.srcObject = null;
      pendingIce = [];
      seenIce = new Set();
      earlyIce = [];
      toldConnected = false;
      applyingAnswer = false;
      bytesReceived = 0;
    }

    function showButtons() {
      const incoming = phase === 'incoming';
      const live = phase === 'outgoing' || phase === 'connecting' || phase === 'connected';
      const ended = phase === 'ended';
      answerBtn.hidden = !incoming;
      declineBtn.hidden = !incoming;
      hangupBtn.hidden = !live;
      muteBtn.hidden = phase !== 'connected';
      const videoTrack = localStream && localStream.getVideoTracks()[0];
      cameraBtn.hidden = phase !== 'connected' || !videoTrack;
      closeBtn.hidden = !ended;
      muteBtn.textContent = muted ? 'Muted' : 'Mute';
      muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
      cameraBtn.textContent = cameraOn ? 'Camera on' : 'Camera off';
      cameraBtn.setAttribute('aria-pressed', cameraOn ? 'true' : 'false');
      avatar.hidden = phase === 'connected' && mode === 'video' && cameraOn;
      localVideo.hidden = !(phase === 'connected' && mode === 'video');
      remoteVideo.hidden = mode !== 'video';
      layer.dataset.mode = mode;
      layer.dataset.phase = phase;
      layer.hidden = phase === 'idle';
      if (phase === 'idle') setTheme('#f7f1ea');
      else setTheme('#1a1411');
      if (callBtn) callBtn.textContent = live ? 'Hang up' : 'Ncall';
      publish();
    }

    function setPhase(next, copy) {
      phase = next;
      if (copy) {
        if (copy.title) title.textContent = copy.title;
        if (copy.status != null) status.textContent = copy.status;
        if (copy.error != null) errorEl.textContent = copy.error;
      }
      showButtons();
    }

    function countdown(call) {
      if (!call || !opts.timeoutMs) return '';
      const left = opts.timeoutMs - (Date.now() - new Date(call.createdAt).getTime());
      if (left <= 0) return 'Finishing…';
      return `${Math.ceil(left / 1000)}s`;
    }

    let tick = null;
    function ensureTick() {
      if (tick) return;
      tick = setInterval(() => {
        if (!currentCall || (phase !== 'outgoing' && phase !== 'incoming')) return;
        const label = phase === 'outgoing' ? `Calling ${otherName()}` : `${currentCall.fromName || 'They'} is calling`;
        status.textContent = `${currentCall.mode === 'video' ? 'Video' : 'Voice'} · ${countdown(currentCall)}`;
        title.textContent = label;
        if (phase === 'outgoing' && callId && !missPosted) {
          const left = (opts.timeoutMs || 45000) - (Date.now() - new Date(currentCall.createdAt).getTime());
          if (left <= 0) {
            missPosted = true;
            post(`/api/calls/${callId}/missed`, { person: me() }).catch(() => {});
          }
        }
      }, 400);
    }

    function showEnded(call) {
      stopRing();
      closePeer();
      const statusName = call && call.status;
      let heading = 'Call ended';
      let detail = '';
      if (statusName === 'missed') {
        heading = 'Missed call';
        detail = me() === call.to ? `You missed ${call.fromName}` : `${call.toName} didn't answer`;
      } else if (statusName === 'declined') {
        heading = 'Declined';
        detail = me() === call.from ? `${call.toName} declined` : 'You declined';
      } else if (statusName === 'cancelled') {
        heading = 'Cancelled';
        detail = 'The call was cancelled';
      } else if (statusName === 'failed') {
        heading = 'Call failed';
        detail = lastError || 'The call could not connect.';
      }
      currentCall = call || currentCall;
      setPhase('ended', { title: heading, status: detail, error: '' });
    }

    function hideAll() {
      rememberDismissed(callId);
      rememberDismissed(currentCall && currentCall.id);
      missPosted = false;
      stopRing();
      closePeer();
      phase = 'idle';
      callId = null;
      currentCall = null;
      muted = false;
      cameraOn = true;
      lastError = '';
      answering = false;
      ending = false;
      picker.hidden = true;
      showButtons();
    }

    async function sendIce(candidate) {
      if (!callId || !candidate) return;
      const payload = candidate.toJSON ? candidate.toJSON() : candidate;
      try {
        await post(`/api/calls/${callId}/signal`, {
          person: me(),
          signal: { kind: 'ice', candidate: payload },
        });
      } catch (err) {
        console.info('ice send failed', err.message);
      }
    }

    function queueIce(candidate) {
      if (!candidate) return;
      const payload = candidate.toJSON ? candidate.toJSON() : candidate;
      const key = payload.candidate || JSON.stringify(payload);
      if (!key || seenIce.has(key)) return;
      seenIce.add(key);
      if (!pc || !pc.remoteDescription) {
        pendingIce.push(payload);
        return;
      }
      pc.addIceCandidate(payload).catch(() => {});
    }

    async function flushIce() {
      const queued = pendingIce.splice(0);
      for (const candidate of queued) {
        try { await pc.addIceCandidate(candidate); } catch { /* ignore duplicates */ }
      }
    }

    function wirePeer(stream, id) {
      const iceServers = opts.getIceServers();
      pc = new RTCPeerConnection({ iceServers });
      callId = id || callId;
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      localStream = stream;
      if (stream.getVideoTracks().length) {
        localVideo.srcObject = stream;
        localVideo.muted = true;
        localVideo.play().catch(() => {});
        cameraOn = stream.getVideoTracks()[0].enabled;
      }
      pc.ontrack = (event) => {
        const remoteStream = event.streams[0] || new MediaStream([event.track]);
        remoteVideo.srcObject = remoteStream;
        remoteAudio.srcObject = remoteStream;
        remoteVideo.play().catch(() => {});
        remoteAudio.play().catch(() => {});
      };
      pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        if (!callId) earlyIce.push(event.candidate);
        else sendIce(event.candidate);
      };
      pc.onconnectionstatechange = () => {
        publish();
        if (!pc) return;
        if (pc.connectionState === 'connected') {
          stopRing();
          setPhase('connected', {
            title: mode === 'video' ? otherName() : otherName(),
            status: 'Connected',
            error: '',
          });
          if (!toldConnected && callId) {
            toldConnected = true;
            post(`/api/calls/${callId}/connected`, { person: me() }).catch(() => {});
          }
        } else if (pc.connectionState === 'failed') {
          lastError = 'The call could not connect.';
          showEnded({ status: 'failed', fromName: '', toName: otherName(), to: otherName() });
          if (callId) post(`/api/calls/${callId}/hangup`, { person: me() }).catch(() => {});
        }
      };
      startStats();
      publish();
    }

    async function waitForIce(peer, ms) {
      if (!peer || peer.iceGatheringState === 'complete') return;
      await new Promise((resolve) => {
        const timer = setTimeout(finish, ms);
        function finish() {
          peer.removeEventListener('icegatheringstatechange', onChange);
          clearTimeout(timer);
          resolve();
        }
        function onChange() {
          if (peer.iceGatheringState === 'complete') finish();
        }
        peer.addEventListener('icegatheringstatechange', onChange);
      });
    }

    function mediaFor(nextMode) {
      return navigator.mediaDevices.getUserMedia({
        audio: true,
        video: nextMode === 'video',
      });
    }

    async function start(nextMode) {
      if (phase !== 'idle' && phase !== 'ended') return;
      if (phase === 'ended') hideAll();
      picker.hidden = true;
      mode = nextMode;
      muted = false;
      cameraOn = nextMode === 'video';
      lastError = '';
      missPosted = false;
      avatar.textContent = otherName().slice(0, 1);
      setPhase('outgoing', { title: `Calling ${otherName()}`, status: 'Starting…', error: '' });
      startRing();
      try {
        const stream = await mediaFor(nextMode);
        wirePeer(stream, null);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await waitForIce(pc, 1500);
        const sdp = pc.localDescription && pc.localDescription.sdp;
        if (!sdp) throw new Error('The call offer was missing.');
        const created = await post('/api/calls', {
          person: me(),
          mode: nextMode,
          offer: sdp,
        });
        currentCall = created.call;
        callId = created.call.id;
        const queued = earlyIce.splice(0);
        for (const candidate of queued) sendIce(candidate);
        setPhase('outgoing', {
          title: `Calling ${otherName()}`,
          status: `${nextMode === 'video' ? 'Video' : 'Voice'} · ${countdown(created.call)}`,
          error: '',
        });
        ensureTick();
      } catch (err) {
        lastError = err.name === 'NotAllowedError'
          ? 'Allow the microphone to place a call.'
          : (err.message || 'The call could not start.');
        if (callId) {
          post(`/api/calls/${callId}/hangup`, { person: me() }).catch(() => {});
        }
        showEnded({ status: 'failed' });
        errorEl.textContent = lastError;
      }
    }

    async function answer(id) {
      if (answering) return;
      if (phase === 'connected' || phase === 'connecting') return;
      answering = true;
      const target = id || callId;
      stopRing();
      setPhase('connecting', { title: `Connecting to ${otherName()}`, status: 'Connecting…', error: '' });
      try {
        let known = currentCall;
        if (!known || known.id !== target) {
          const lookup = await fetch(`/p/${opts.code}/api/calls/${target}`).then((res) => res.json());
          known = lookup.call;
          if (lookup.offer) currentCall = known;
        }
        if (!known || (known.status !== 'ringing' && known.status !== 'connecting')) {
          showEnded(known || { status: 'ended' });
          answering = false;
          return;
        }
        mode = known.mode || mode;
        currentCall = known;
        callId = known.id;
        const stream = await mediaFor(mode);
        wirePeer(stream, known.id);
        const result = await post(`/api/calls/${known.id}/answer`, { person: me() });
        currentCall = result.call;
        await pc.setRemoteDescription({ type: 'offer', sdp: result.offer });
        for (const candidate of result.ice || []) queueIce(candidate);
        await flushIce();
        const reply = await pc.createAnswer();
        await pc.setLocalDescription(reply);
        await waitForIce(pc, 1200);
        await post(`/api/calls/${known.id}/signal`, {
          person: me(),
          signal: { kind: 'answer', sdp: pc.localDescription.sdp },
        });
        const queued = earlyIce.splice(0);
        for (const candidate of queued) sendIce(candidate);
        closeNotifications();
      } catch (err) {
        lastError = err.name === 'NotAllowedError'
          ? 'Tap Answer and allow the microphone.'
          : (err.message || 'Could not answer.');
        if (err.name === 'NotAllowedError') {
          setPhase('incoming', {
            title: `${(currentCall && currentCall.fromName) || 'They'} is calling`,
            status: 'Tap Answer to allow the microphone',
            error: lastError,
          });
        } else {
          showEnded(currentCall || { status: 'failed' });
          errorEl.textContent = lastError;
        }
      } finally {
        answering = false;
        publish();
      }
    }

    async function decline() {
      if (!callId) return hideAll();
      const id = callId;
      showEnded({ ...(currentCall || {}), status: 'declined', toName: otherName(), from: otherName() });
      try { await post(`/api/calls/${id}/hangup`, { person: me() }); } catch { /* already ended */ }
    }

    async function hangup() {
      if (ending) return;
      ending = true;
      const id = callId;
      const wasRingingOut = phase === 'outgoing';
      showEnded({
        ...(currentCall || {}),
        status: wasRingingOut ? 'cancelled' : 'ended',
        toName: otherName(),
        fromName: opts.myName ? opts.myName() : '',
      });
      if (id) {
        try { await post(`/api/calls/${id}/hangup`, { person: me() }); } catch { /* already ended */ }
      }
      ending = false;
    }

    function setMuted(next) {
      muted = next;
      if (localStream) {
        localStream.getAudioTracks().forEach((track) => { track.enabled = !next; });
      }
      showButtons();
    }

    function setCamera(next) {
      cameraOn = next;
      if (localStream) {
        localStream.getVideoTracks().forEach((track) => { track.enabled = next; });
      }
      localVideo.classList.toggle('is-off', !next);
      showButtons();
    }

    function closeNotifications() {
      if (!navigator.serviceWorker) return;
      navigator.serviceWorker.ready.then((reg) => reg.getNotifications({ tag: 'ncall' })).then((notes) => {
        notes.forEach((note) => note.close());
      }).catch(() => {});
    }

    function onServerCall(call) {
      if (!call) {
        // A call we are still placing has no id yet. A poll that sees no
        // server call must not tear that down.
        if (callId && (phase === 'outgoing' || phase === 'incoming' || phase === 'connecting' || phase === 'connected')) {
          showEnded({ status: 'ended', toName: otherName() });
        }
        return;
      }
      const terminal = ['missed', 'declined', 'cancelled', 'ended'].includes(call.status);
      if (terminal && dismissed.has(call.id)) return;
      // Ignore a call that finished before this page opened. A decline or
      // a missed call that lands while the page is open still shows.
      if (terminal && call.id !== callId && !endedDuringThisVisit(call)) return;
      currentCall = call;
      if (pc && callId === call.id) {
        if (['missed', 'declined', 'cancelled', 'ended'].includes(call.status)) showEnded(call);
        else if (call.status === 'connected' && phase !== 'connected') {
          stopRing();
          setPhase('connected', { title: otherName(), status: 'Connected', error: '' });
        }
        return;
      }
      if (call.to === me() && call.status === 'ringing') {
        if (phase === 'incoming' && callId === call.id) return;
        if (phase === 'outgoing' || phase === 'connecting' || phase === 'connected') return;
        callId = call.id;
        mode = call.mode;
        setPhase('incoming', {
          title: `${call.fromName} is calling`,
          status: `${call.mode === 'video' ? 'Video' : 'Voice'} · ${countdown(call)}`,
          error: '',
        });
        avatar.textContent = (call.fromName || 'N').slice(0, 1);
        startRing();
        ensureTick();
        return;
      }
      if (['missed', 'declined', 'cancelled', 'ended'].includes(call.status)) {
        if (pc && !callId) return;
        if (!callId || call.id === callId) showEnded(call);
      }
    }

    async function onSignal(msg) {
      if (!msg || msg.from === me()) return;
      if (callId && msg.callId && msg.callId !== callId) return;
      const signal = msg.signal;
      if (!signal) return;
      if (signal.kind === 'answer' && pc && !applyingAnswer && pc.signalingState === 'have-local-offer') {
        applyingAnswer = true;
        try {
          await pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
          await flushIce();
        } catch (err) {
          if (!pc || pc.signalingState !== 'stable') {
            applyingAnswer = false;
            console.info('answer failed', err.message);
          }
        }
        return;
      }
      if (signal.kind === 'ice') queueIce(signal.candidate);
    }

    function onSocket(msg) {
      if (!msg) return;
      if (msg.type === 'signal') onSignal(msg);
      if (msg.type === 'call') onServerCall(msg.call);
      if (msg.type === 'hello') {
        if (msg.ice) msg.ice.forEach((candidate) => queueIce(candidate));
        if (msg.call) onServerCall(msg.call);
      }
    }

    function openPicker() {
      if (phase === 'incoming') { decline(); return; }
      if (phase === 'outgoing' || phase === 'connecting' || phase === 'connected') { hangup(); return; }
      if (phase === 'ended') hideAll();
      pickerSub.textContent = `Call ${otherName()}`;
      picker.hidden = false;
      if (opts.refreshIce) opts.refreshIce().catch(() => {});
    }

    async function openRoute(route) {
      if (!route || !route.callId) return;
      callId = route.callId;
      if (route.answer) {
        await answer(route.callId);
        return;
      }
      try {
        const data = await fetch(`/p/${opts.code}/api/calls/${route.callId}`).then((res) => res.json());
        if (data.call) onServerCall(data.call);
        else showEnded({ status: 'ended' });
      } catch {
        showEnded({ status: 'ended' });
      }
    }

    voiceBtn.addEventListener('click', () => start('audio'));
    videoBtn.addEventListener('click', () => start('video'));
    cancelBtn.addEventListener('click', () => { picker.hidden = true; });
    answerBtn.addEventListener('click', () => answer(callId));
    declineBtn.addEventListener('click', () => decline());
    hangupBtn.addEventListener('click', () => hangup());
    closeBtn.addEventListener('click', () => hideAll());
    muteBtn.addEventListener('click', () => setMuted(!muted));
    cameraBtn.addEventListener('click', () => setCamera(!cameraOn));
    if (callBtn) callBtn.addEventListener('click', openPicker);
    picker.addEventListener('click', (event) => {
      if (event.target === picker) picker.hidden = true;
    });

    ensureTick();
    publish();

    return { onServerCall, onSocket, openRoute, openPicker, hangup, hideAll };
  }

  window.NCall = { mount };
})();
