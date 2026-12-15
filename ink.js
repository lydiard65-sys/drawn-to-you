(function () {
  const INTRA_CAP_MS = 180;
  const INTER_CAP_MS = 700;
  // Drawings are stored in 0..1 coordinates of a box with aspect ratio ar
  // (width / height). Every screen draws them into the same box shape, and
  // line widths scale with the box width, so a note looks the same on an
  // iPhone and an Android phone.
  const DEFAULT_AR = 1.7;
  const REF_W = 340;
  // A finger on iPhone (no 3D Touch) reports pressure 0. Many Android phones
  // report a constant 0.5 or 1.0. Only pressure that really varies is used.
  const PRESSURE_SPREAD = 0.08;

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function roundTo(value, places) {
    const factor = 10 ** places;
    return Math.round(value * factor) / factor;
  }

  function distanceToSegment(point, start, end) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = Math.hypot(dx, dy);
    // A closed loop (heart, circle) starts and ends on the same spot.
    if (length < 1e-9) return Math.hypot(point.x - start.x, point.y - start.y);
    return Math.abs((point.x - start.x) * dy - (point.y - start.y) * dx) / length;
  }

  function rdp(points, epsilon) {
    if (points.length < 3) return points.slice();
    let max = 0;
    let index = 0;
    const first = points[0];
    const last = points[points.length - 1];
    for (let i = 1; i < points.length - 1; i += 1) {
      const dist = distanceToSegment(points[i], first, last);
      if (dist > max) {
        max = dist;
        index = i;
      }
    }
    if (max > epsilon) {
      const left = rdp(points.slice(0, index + 1), epsilon);
      const right = rdp(points.slice(index), epsilon);
      return left.slice(0, -1).concat(right);
    }
    return [first, last];
  }

  function simplifyInk(ink) {
    if (!ink || !Array.isArray(ink.strokes)) return { v: 1, ar: DEFAULT_AR, strokes: [] };
    const strokes = [];
    let total = 0;
    for (const stroke of ink.strokes) {
      if (!stroke || !stroke.points || !stroke.points.length) continue;
      let points = rdp(stroke.points, stroke.points.length > 300 ? 0.01 : 0.004);
      if (points.length > 320) points = rdp(stroke.points, 0.012);
      if (total + points.length > 1000) points = points.slice(0, Math.max(2, 1000 - total));
      total += points.length;
      strokes.push({
        hasPressure: Boolean(stroke.hasPressure),
        points: points.map((pt) => ({
          x: roundTo(pt.x, 3),
          y: roundTo(pt.y, 3),
          t: Math.round(pt.t),
          p: stroke.hasPressure && pt.p != null ? roundTo(pt.p, 2) : null,
        })),
      });
      if (total >= 1000) break;
    }
    return { v: 1, ar: inkAr(ink), strokes };
  }

  function inkAr(ink) {
    const ar = Number(ink && ink.ar);
    return Number.isFinite(ar) && ar > 0.3 && ar < 5 ? roundTo(ar, 3) : DEFAULT_AR;
  }

  function buildReplayTimeline(ink) {
    const events = [];
    let lastOrig = null;
    let lastStroke = -1;
    let cursor = 0;
    const strokes = (ink && ink.strokes) || [];
    strokes.forEach((stroke, strokeIndex) => {
      let prev = null;
      (stroke.points || []).forEach((pt) => {
        if (lastOrig == null) cursor = 0;
        else {
          const gap = Math.max(0, pt.t - lastOrig);
          const cap = strokeIndex !== lastStroke ? INTER_CAP_MS : INTRA_CAP_MS;
          cursor += Math.min(gap, cap);
        }
        events.push({
          s: strokeIndex,
          pt,
          t: cursor,
          prev,
          hasPressure: Boolean(stroke.hasPressure),
        });
        prev = pt;
        lastOrig = pt.t;
        lastStroke = strokeIndex;
      });
    });
    return { events, duration: cursor || 0, ar: inkAr(ink) };
  }

  function prepare(canvas) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w < 2 || h < 2) return null;
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function fitBox(w, h, ar) {
    let bw = w;
    let bh = w / ar;
    if (bh > h) { bh = h; bw = h * ar; }
    return { ox: (w - bw) / 2, oy: (h - bh) / 2, bw, bh };
  }

  function lineWidth(event, ar, scale) {
    let width;
    if (event.hasPressure && event.pt.p != null) width = 1.2 + clamp(event.pt.p, 0, 1) * 4.4;
    else if (!event.prev) width = 2.5;
    else {
      const dx = (event.pt.x - event.prev.x) * REF_W;
      const dy = (event.pt.y - event.prev.y) * (REF_W / ar);
      const dt = Math.max(8, event.pt.t - event.prev.t);
      const speed = Math.hypot(dx, dy) / dt;
      width = clamp(4.6 - speed * 7, 1.15, 4.6);
    }
    return Math.max(0.6, width * scale);
  }

  function drawEvents(canvas, timeline, elapsed) {
    const view = prepare(canvas);
    if (!view) return false;
    const { ctx, w, h } = view;
    ctx.clearRect(0, 0, w, h);
    const ar = timeline.ar || DEFAULT_AR;
    const { ox, oy, bw } = fitBox(w, h, ar);
    const bh = bw / ar;
    const scale = bw / REF_W;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#2c241e';
    ctx.fillStyle = '#2c241e';
    for (const event of timeline.events) {
      if (event.t > elapsed) break;
      const x = ox + event.pt.x * bw;
      const y = oy + event.pt.y * bh;
      const width = lineWidth(event, ar, scale);
      if (!event.prev) {
        ctx.beginPath();
        ctx.arc(x, y, Math.max(0.8, width / 2), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(ox + event.prev.x * bw, oy + event.prev.y * bh);
        ctx.lineTo(x, y);
        ctx.lineWidth = width;
        ctx.stroke();
      }
    }
    return true;
  }

  function drawInk(canvas, ink) {
    return drawEvents(canvas, buildReplayTimeline(ink), Infinity);
  }

  function publishReplay(detail) {
    window.__nchat = window.__nchat || {};
    window.__nchat.replay = detail;
  }

  let activeStop = null;

  function replay(canvas, ink, options) {
    if (activeStop) activeStop();
    const timeline = buildReplayTimeline(ink);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches && !(options && options.force);
    publishReplay({ state: reduced ? 'done' : 'playing', duration: timeline.duration, startedAt: performance.now(), endedAt: null });
    canvas.dataset.replayState = reduced ? 'done' : 'playing';
    canvas.dataset.replayDuration = String(timeline.duration);
    if (reduced) {
      drawInk(canvas, ink);
      publishReplay({ state: 'done', duration: timeline.duration, startedAt: performance.now(), endedAt: performance.now() });
      if (options && options.onDone) options.onDone();
      activeStop = null;
      return function stop() {};
    }
    let stopped = false;
    const started = performance.now();
    function frame(now) {
      if (stopped) return;
      const elapsed = now - started;
      const drew = drawEvents(canvas, timeline, elapsed);
      if (!drew) {
        requestAnimationFrame(frame);
        return;
      }
      if (elapsed >= timeline.duration + 40) {
        drawEvents(canvas, timeline, Infinity);
        canvas.dataset.replayState = 'done';
        publishReplay({ state: 'done', duration: timeline.duration, startedAt: started, endedAt: performance.now() });
        if (options && options.onDone) options.onDone();
        return;
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    activeStop = function stop() { stopped = true; };
    return activeStop;
  }

  function attach(canvas) {
    const strokes = [];
    let current = null;
    let t0 = null;
    let strokeHasPressure = false;
    let pMin = Infinity;
    let pMax = -Infinity;
    let ar = null;

    function box() {
      const rect = canvas.getBoundingClientRect();
      const a = ar || ((rect.width || 1) / (rect.height || 1));
      const fit = fitBox(rect.width || 1, rect.height || 1, a);
      return { rect, a, fit };
    }

    function snapshot() {
      const copy = strokes.map((stroke) => ({
        hasPressure: stroke.hasPressure,
        points: stroke.points.map((pt) => ({ ...pt })),
      }));
      if (current && current.length) {
        copy.push({
          hasPressure: strokeHasPressure,
          points: current.map((pt) => ({
            x: pt.x,
            y: pt.y,
            t: pt.t,
            p: strokeHasPressure ? roundTo(pt.p, 2) : null,
          })),
        });
      }
      return { v: 1, ar: ar || DEFAULT_AR, strokes: copy };
    }

    function redraw() {
      drawInk(canvas, snapshot());
    }

    function pointFrom(event) {
      const { rect, fit } = box();
      const pressure = typeof event.pressure === 'number' ? event.pressure : 0.5;
      if (event.pointerType !== 'mouse' && pressure > 0) {
        pMin = Math.min(pMin, pressure);
        pMax = Math.max(pMax, pressure);
        strokeHasPressure = pMax - pMin > PRESSURE_SPREAD;
      }
      return {
        x: roundTo(clamp((event.clientX - rect.left - fit.ox) / fit.bw, 0, 1), 3),
        y: roundTo(clamp((event.clientY - rect.top - fit.oy) / fit.bh, 0, 1), 3),
        t: Math.max(0, Math.round(performance.now() - t0)),
        p: pressure,
      };
    }

    function pushPoint(event) {
      const samples = typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : null;
      const list = samples && samples.length ? samples : [event];
      for (const sample of list) current.push(pointFrom(sample));
    }

    function onDown(event) {
      if (!event.isPrimary || current) return;
      if (event.cancelable) event.preventDefault();
      try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      if (t0 == null) t0 = performance.now();
      if (ar == null) {
        const rect = canvas.getBoundingClientRect();
        ar = roundTo((rect.width || 1) / (rect.height || 1), 3);
      }
      strokeHasPressure = false;
      pMin = Infinity;
      pMax = -Infinity;
      current = [];
      pushPoint(event);
      redraw();
    }

    function onMove(event) {
      if (!current || !event.isPrimary || event.pointerId == null) return;
      if (event.cancelable) event.preventDefault();
      pushPoint(event);
      redraw();
    }

    function finish() {
      if (!current) return;
      const points = current.map((pt) => ({
        x: pt.x,
        y: pt.y,
        t: pt.t,
        p: strokeHasPressure ? roundTo(pt.p, 2) : null,
      }));
      if (points.length) strokes.push({ hasPressure: strokeHasPressure, points });
      current = null;
      strokeHasPressure = false;
      redraw();
    }

    function onUp(event) {
      if (!current || !event.isPrimary) return;
      const { rect, fit } = box();
      const x = clamp((event.clientX - rect.left - fit.ox) / fit.bw, 0, 1);
      const y = clamp((event.clientY - rect.top - fit.oy) / fit.bh, 0, 1);
      const last = current[current.length - 1];
      if (!last || Math.hypot(x - last.x, y - last.y) > 0.008) pushPoint(event);
      finish();
    }

    function blockTouch(event) { if (event.cancelable) event.preventDefault(); }
    canvas.addEventListener('touchstart', blockTouch, { passive: false });
    canvas.addEventListener('touchmove', blockTouch, { passive: false });
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);

    return {
      getInk() {
        finish();
        return simplifyInk({ v: 1, ar: ar || DEFAULT_AR, strokes });
      },
      hasStrokes() {
        return strokes.length > 0 || Boolean(current && current.length);
      },
      clear() {
        strokes.splice(0, strokes.length);
        current = null;
        t0 = null;
        ar = null;
        strokeHasPressure = false;
        const view = prepare(canvas);
        if (view) view.ctx.clearRect(0, 0, view.w, view.h);
      },
      destroy() {
        canvas.removeEventListener('touchstart', blockTouch);
        canvas.removeEventListener('touchmove', blockTouch);
        canvas.removeEventListener('pointerdown', onDown);
        canvas.removeEventListener('pointermove', onMove);
        canvas.removeEventListener('pointerup', onUp);
        canvas.removeEventListener('pointercancel', onUp);
      },
    };
  }

  window.Ink = {
    INTRA_CAP_MS,
    INTER_CAP_MS,
    simplifyInk,
    buildReplayTimeline,
    drawInk,
    replay,
    attach,
  };
})();
