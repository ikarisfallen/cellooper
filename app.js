// Cellooper's screen. All the audio is in engine.js, on the audio thread: this file sends it presses and settings, and
// draws the state it reports. The input (usb.js), the drum loops (samples.js) and the note finder
// that Calibrate uses (listen.js) are shared with the other bass apps, from cellobass-tools-utils.
//   ?sim   a pretend bass instead of an input, to try things with nothing plugged in
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id), SIM = new URLSearchParams(location.search).has('sim');

  /* ---------------- settings ---------------- */

  const prefs = Object.assign({ mode: 'blend', sound: 'off', bpm: 100, beats: 4, kit: 100, click: 'first', hear: 'always', clickVol: 100, drumVol: 100, auto: true, tracks: [{}, {}], device: '', delays: {} },
    (() => { try { return JSON.parse(localStorage.getItem('cellooper-prefs')); } catch { return null; } })());
  const save = () => { try { localStorage.setItem('cellooper-prefs', JSON.stringify(prefs)); } catch { /* private window */ } };
  const send = (m, give) => { if (engine) engine.port.postMessage(m, give || []); };
  // The tempo: off, a metronome (any tempo), or drums (the tempos there are loops for, in 4/4).
  const on = () => prefs.sound !== 'off', drums = () => prefs.sound === 'drums';
  const bpm = () => (drums() ? prefs.kit : prefs.bpm), beats = () => (drums() ? 4 : prefs.beats);
  const gridNow = () => ({ on: on(), bpm: bpm(), beats: beats(), sound: prefs.sound });
  // The live effects (engine.js has what they do), their names here, and where their knobs start.
  const FX = { filter: ['Filter', 45], wah: ['Auto-wah', 60], drive: ['Drive', 40], chorus: ['Chorus', 50], tremolo: ['Tremolo', 60], echo: ['Echo', 45] };
  const fxOf = (i, k) => ({ on: false, amt: FX[k][1], ...(prefs.tracks[i].fx || {})[k] }), voiceOf = (i) => prefs.tracks[i].sound || 'natural';
  const trackNow = (i) => ({
    do: 'set', track: i, oct: !!prefs.tracks[i].oct, rev: !!prefs.tracks[i].rev, vol: (prefs.tracks[i].vol ?? 100) / 100, sound: voiceOf(i),
    fx: Object.fromEntries(Object.keys(FX).map((k) => { const f = fxOf(i, k); return [k, { on: f.on, amt: f.amt / 100 }]; })),
  });

  let toastTimer = 0;
  function toast(text) { $('toast').textContent = text; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500); }

  /* ---------------- audio ---------------- */

  let ctx = null, engine = null, starting = null;
  // What the engine last reported. Before it runs: two empty tracks.
  let S = { base: 0, origin: 0, gridOrigin: 0, tracks: [0, 1].map(() => ({ state: 'empty', len: 0, origin: 0, pend: null, rec: null })) };

  // The reverb: noise dying away over two seconds, without the lows, so a bass stays clear under it.
  function room(c) {
    const n = Math.round(2.2 * c.sampleRate), wait = Math.round(0.015 * c.sampleRate), buf = c.createBuffer(2, n, c.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let low = 0;
      for (let i = wait; i < n; i++) {
        const t = (i - wait) / c.sampleRate, bright = 0.25 + 0.55 * Math.exp(-t * 4); // (the highs die first)
        low += (Math.random() * 2 - 1 - low) * bright;
        d[i] = low * Math.exp(-t * 3.1);
      }
    }
    return buf;
  }

  function start() {
    if (!starting) starting = (async () => {
      ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
      ctx.resume();
      await ctx.audioWorklet.addModule('engine.js');
      engine = new AudioWorkletNode(ctx, 'looper', { numberOfInputs: 1, numberOfOutputs: 2, outputChannelCount: [2, 1], channelCount: 1, channelCountMode: 'explicit' });
      engine.port.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'state') { const was = S; S = m; levels(was); controls(); }
        else if (m.type === 'level') level = Math.max(m.peak, level * 0.8);
        else if (m.type === 'say') toast(m.text);
        else if (m.type === 'calibrated') calibrated(m);
        else if (m.type === 'make') make(m);
      };
      engine.onprocessorerror = () => toast('The audio engine stopped. Close the app and open it again.');
      const cut = ctx.createBiquadFilter(), verb = ctx.createConvolver(), wet = ctx.createGain();
      cut.type = 'highpass'; cut.frequency.value = 180; verb.buffer = room(ctx); wet.gain.value = 0.5;
      engine.connect(ctx.destination, 0);
      engine.connect(cut, 1); cut.connect(verb); verb.connect(wet); wet.connect(ctx.destination);
      send({ do: 'set', auto: prefs.auto, mode: prefs.mode, grid: gridNow(), click: prefs.click, hear: prefs.hear, clickVol: prefs.clickVol / 100, drumVol: prefs.drumVol / 100 });
      send(trackNow(0)); send(trackNow(1));
      if (drums()) await loadKit(prefs.kit).catch(noKit);
    })().catch((e) => { starting = null; toast('Sound could not be started: ' + e.message); throw e; });
    return starting;
  }

  // Pads and synths are made from a whole loop by sounds.js, on a thread of its own. The engine asks, and gets it back.
  let maker = null;
  function make(m) {
    if (!maker) {
      maker = new Worker('sounds.js');
      maker.onmessage = ({ data: { i, id, l, r } }) => send({ do: 'made', i, id, l, r }, [l.buffer, r.buffer]);
      maker.onerror = () => { // back to the loop as it is, rather than waiting for ever
        maker.terminate(); maker = null;
        S.tracks.forEach((t, i) => { if (t.making) { prefs.tracks[i].sound = 'natural'; send(trackNow(i)); } });
        save(); controls(); toast('That sound could not be made, so the track stays natural.');
      };
    }
    maker.postMessage(m, [m.data.buffer]);
  }

  // A new loop that came in very quietly has been turned up by the engine, but it is better cured at the Mustang: say so,
  // once. One that came in too loud cannot be repaired.
  let told = false;
  function levels(was) {
    S.tracks.forEach((t, i) => {
      if (t.state !== 'playing' || was.tracks[i].state !== 'recording') return;
      if (t.peak > 0.98) toast('That came in too loud. Turn the volume wheel on the Mustang down a little.');
      else if (t.peak < 0.06 && !told) { told = true; toast(t.peak < 0.002 ? 'Nothing was heard. Check the cable and the volume on your bass.' : 'Your bass comes in quietly. ' + (prefs.auto ? 'This loop was turned up, but the ' : 'The ') + 'volume wheel on the Mustang makes it stronger.'); }
    });
  }

  // The shared drum loops, and a gain for each that evens them out.
  const { samples, usb } = window.RP, KITS = { 60: 0.7, 80: 0.75, 100: 0.5, 120: 0.32, 140: 0.8, 160: 0.28 };
  const kits = {};
  function loadKit(tempo) { // resolves when the engine has it
    if (!kits[tempo]) kits[tempo] = (async () => {
      const buf = await samples.drumLoop(() => ctx, tempo), l = buf.getChannelData(0).slice(), rr = buf.getChannelData(buf.numberOfChannels - 1).slice();
      send({ do: 'addDrum', bpm: tempo, l, r: rr, beats: samples.loopBeats(buf.duration, tempo), gain: KITS[tempo] });
    })().catch((e) => { delete kits[tempo]; throw e; });
    return kits[tempo];
  }
  const noKit = () => toast('That drum loop could not be loaded, so you get clicks.');

  // The frame that was being heard at a moment of performance.now(), the clock of taps and of the screen.
  function heard(ms) {
    const rate = ctx.sampleRate, guess = ctx.currentTime - (ctx.outputLatency || 0.04) - (performance.now() - ms) / 1000;
    if (ctx.getOutputTimestamp) {
      const ts = ctx.getOutputTimestamp();
      if (ts.performanceTime) { const t = ts.contextTime + (ms - ts.performanceTime) / 1000; if (Math.abs(t - guess) < 0.25) return t * rate; } // (some phones report nonsense)
    }
    return guess * rate;
  }

  /* ---------------- input ---------------- */

  let input = null, connecting = null, level = 0;

  function showInput(text, cls) { $('input-label').textContent = text; $('input').className = cls || ''; }

  function closeInput() {
    if (!input) return;
    if (input.stream) input.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    input.src.disconnect(); input = null; level = 0;
  }

  function connect() { if (!connecting) connecting = connectNow().finally(() => { connecting = null; }); return connecting; }
  async function connectNow() {
    await start();
    if (SIM) { if (!input) { input = { id: 'sim', src: pretend() }; input.src.connect(engine); showInput('Pretend bass', 'on'); } return; }
    try {
      const devs = (await usb.inputs()).filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications'); // (those two are other names for one of the rest)
      const dev = devs.find((d) => d.deviceId === prefs.device) || devs.find(usb.isUsb) || devs[0];
      listDevices(devs);
      if (!dev) throw new Error('no audio input');
      if (input && input.id === dev.deviceId) return;
      closeInput();
      const stream = await usb.open(dev.deviceId);
      const src = ctx.createMediaStreamSource(stream), track = stream.getAudioTracks()[0];
      src.connect(engine);
      input = { id: dev.deviceId, stream, src, lag: (track.getSettings ? track.getSettings().latency : 0) || 0.02 };
      track.onended = () => { closeInput(); showInput('Unplugged', 'other'); toast('The input was unplugged.'); };
      const plugged = usb.isUsb(dev);
      showInput(plugged ? 'USB' : 'No USB', plugged ? 'on' : 'other');
      if (!plugged) toast('No USB input found, so this is using ' + (dev.label || 'the microphone') + '.');
      sendDelay();
    } catch (e) {
      closeInput();
      showInput(e.name === 'NotAllowedError' ? 'Not allowed' : 'No input', 'other');
      toast(e.name === 'NotAllowedError' ? 'Allow the microphone for this page to record your bass.' : 'No audio input was found.');
    }
  }

  function listDevices(devs) {
    const sel = $('device');
    sel.replaceChildren(new Option('USB if plugged in', ''), ...devs.filter((d) => d.label).map((d) => new Option(d.label, d.deviceId)));
    sel.value = devs.some((d) => d.deviceId === prefs.device) ? prefs.device : '';
  }

  function pretend() { // a pluck every half second
    const r = ctx.sampleRate, buf = ctx.createBuffer(1, 2 * r, r), d = buf.getChannelData(0), src = ctx.createBufferSource();
    [98, 123.5, 146.8, 98].forEach((f, k) => { for (let i = 0; i < r / 2; i++) { const t = i / r; for (let h = 1; h < 6; h++) d[k * r / 2 + i] += 0.25 / h * Math.exp(-t * (3 + h)) * Math.sin(2 * Math.PI * f * h * t); } });
    src.buffer = buf; src.loop = true; src.start();
    return src;
  }

  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', () => { if (engine && !SIM && !busy()) connect(); });

  /* ---------------- the delay: sound out, played along to, and back in ---------------- */

  const outNow = () => (ctx && ctx.outputLatency) || 0.04;
  // Measured by Calibrate, or else a guess from what the browser says. Measured with another output (since changed to
  // Bluetooth, say) it no longer holds.
  function delay() {
    const d = prefs.delays[input ? input.id : ''];
    return d && Math.abs(d.out - outNow()) < 0.03 ? { s: d.s, known: true } : { s: outNow() + ((input && input.lag) || 0.02), known: false };
  }
  function sendDelay() { send({ do: 'set', latency: delay().s }); showDelay(); }
  function setDelay(s) { prefs.delays[input ? input.id : ''] = { s: Math.max(0, Math.min(0.4, s)), out: outNow() }; save(); sendDelay(); }
  function showDelay() {
    const d = delay();
    $('delay').textContent = Math.round(d.s * 1000) + ' ms';
    $('delay-text').textContent = 'How long sound takes through the phone and back. ' + (d.known ? 'If a new loop comes back late, raise it; early, lower it.' : 'This is a guess until you calibrate, so new loops may come back a little early or late.');
  }

  function calibrated({ data, beat }) {
    const rate = ctx.sampleRate, notes = window.RP.analysis.detectOnsets(data, rate, 0.5), offs = [];
    for (let k = 4; k < 12; k++) {
      const at = k * beat / rate, near = notes.map((t) => t - at).filter((o) => o > -0.12 && o < 0.4).sort((a, b) => Math.abs(a) - Math.abs(b))[0];
      if (near !== undefined) offs.push(near);
    }
    offs.sort((a, b) => a - b);
    const mid = offs[offs.length >> 1], good = offs.filter((o) => Math.abs(o - mid) < 0.04).length;
    if (good < 5) { $('cal-text').textContent = offs.length < 5 ? `Only heard ${offs.length} of 8 notes. Check the input and try again.` : 'Your notes were too uneven to tell. Try again, one short note on each click.'; return; }
    setDelay(mid);
    $('cal-text').textContent = `Done. ${good} of 8 notes agreed on ${Math.round(delay().s * 1000)} ms.`;
  }

  /* ---------------- presses ---------------- */

  const busy = () => S.tracks.some((t) => t.state === 'armed' || t.state === 'recording');

  async function press(i, stamp) {
    let at = stamp;
    if (!engine || ctx.state !== 'running' || (!input && S.tracks[i].state === 'empty')) {
      const t0 = performance.now();
      try { if (ctx) await ctx.resume(); await connect(); } catch { return; }
      if (!input && S.tracks[i].state === 'empty') return;
      if (performance.now() - t0 > 1500) { toast('Ready. Tap again to record.'); return; } // (a permission question came first)
      at = performance.now();
    }
    if (S.tracks[i].state === 'empty') sendDelay();
    send({ do: 'press', i, at: heard(at) });
  }

  async function overdub(i, stamp) {
    if (S.tracks[i].state === 'empty' || S.tracks[i].state === 'armed') return;
    if (!input) { await connect(); if (input) toast('Ready. Tap Overdub again.'); return; }
    sendDelay();
    send({ do: 'overdub', i, at: heard(stamp) });
  }

  const going = () => !!S.drumming || S.tracks.some((t) => t.state === 'playing' || t.state === 'armed');
  async function all() {
    try { await start(); await ctx.resume(); } catch { return; }
    send({ do: going() ? 'stopAll' : 'playAll' });
  }

  /* ---------------- the screen ---------------- */

  const T = [0, 1].map((i) => {
    const el = $('track').content.firstElementChild.cloneNode(true), q = (s) => el.querySelector(s);
    const t = { el, ring: q('.ring'), bar: q('.bar'), num: q('.num'), icon: q('.icon'), what: q('.what'), sub: q('.sub'), clear: q('.clear'), dub: q('.dub'), oct: q('.oct'), rev: q('.rev'), snd: q('.snd'), sure: 0 };
    el.setAttribute('aria-label', 'Track ' + (i + 1));
    t.ring.addEventListener('pointerdown', (e) => { if (e.button === 0) press(i, e.timeStamp); });
    t.ring.addEventListener('click', (e) => { if (e.detail === 0) press(i, e.timeStamp); }); // (keyboard, screen reader)
    t.ring.addEventListener('contextmenu', (e) => e.preventDefault());
    for (const k of ['oct', 'rev']) t[k].onclick = () => { prefs.tracks[i][k] = !prefs.tracks[i][k]; save(); send(trackNow(i)); controls(); };
    t.snd.onclick = () => openSound(i);
    t.dub.addEventListener('pointerdown', (e) => { if (e.button === 0) overdub(i, e.timeStamp); });
    t.dub.addEventListener('click', (e) => { if (e.detail === 0) overdub(i, e.timeStamp); });
    t.clear.onclick = () => { // twice, unless it is still being recorded
      if (S.tracks[i].state === 'armed' || S.tracks[i].state === 'recording' || t.sure) { clearTimeout(t.sure); t.sure = 0; send({ do: 'clear', i }); }
      else t.sure = setTimeout(() => { t.sure = 0; controls(); }, 2500);
      controls();
    };
    $('tracks').append(el);
    return t;
  });

  // A track's sound: the instrument it is turned into, and its live effects. Everything is heard at once if it plays.
  let shown = 0;
  function setTrack(i, change) { Object.assign(prefs.tracks[i], change); save(); send(trackNow(i)); controls(); }
  const setFx = (i, k, change) => setTrack(i, { fx: { ...prefs.tracks[i].fx, [k]: { ...fxOf(i, k), ...change } } });
  const rows = Object.keys(FX).map((k) => {
    const el = document.createElement('div'), b = document.createElement('button'), knob = document.createElement('input');
    el.className = 'fx'; b.className = 'toggle'; b.textContent = FX[k][0];
    knob.type = 'range'; knob.min = 0; knob.max = 100; knob.setAttribute('aria-label', FX[k][0] + ' amount');
    b.onclick = () => setFx(shown, k, { on: !fxOf(shown, k).on });
    knob.oninput = () => setFx(shown, k, { amt: +knob.value, on: true });
    el.append(b, knob); $('fx-list').append(el);
    return { k, b, knob };
  });
  function openSound(i) { shown = i; controls(); $('fx').showModal(); }
  function soundText(i) { // under the Sound button: what is on
    const names = [voiceOf(i) === 'natural' ? '' : S.tracks[i].making ? 'making ' + voiceOf(i) : voiceOf(i), ...Object.keys(FX).filter((k) => fxOf(i, k).on).map((k) => FX[k][0].toLowerCase())].filter(Boolean);
    return names.length > 2 ? names[0] + ' +' + (names.length - 1) : names.join(', ');
  }
  function drawSound() {
    const v = voiceOf(shown), t = S.tracks[shown];
    text($('fx-title'), 'Track ' + (shown + 1) + ' sound');
    for (const b of $('voice').children) press01(b, b.dataset.v === v);
    text($('fx-note'), t.making ? 'Making the ' + v + '...' : v === 'natural' ? 'The loop as you played it.' : v === 'pad' ? 'Soft and wide, without the plucks.' : 'Buzzy and held, with a filter that opens on each note.');
    for (const { k, b, knob } of rows) { const f = fxOf(shown, k); press01(b, f.on); if (+knob.value !== f.amt) knob.value = f.amt; }
  }

  // Undo goes back through everything recorded, the last first. A whole loop takes a second tap, as Clear does.
  let undoSure = 0;
  function undo() {
    if (!S.undo) return;
    const ask = S.undo.kind === 'loop' && !undoSure;
    clearTimeout(undoSure);
    undoSure = ask ? setTimeout(() => { undoSure = 0; controls(); }, 2500) : 0;
    if (!ask) send({ do: 'undo' });
    controls();
  }

  const press01 = (el, on) => el.setAttribute('aria-pressed', on ? 'true' : 'false');
  const text = (el, s) => { if (el.textContent !== s) el.textContent = s; };

  // Everything that only changes when something happens.
  function controls() {
    const locked = !!S.base || busy();
    for (const b of $('sound').children) press01(b, b.dataset.v === prefs.sound);
    $('metro-more').hidden = !on(); $('any-tempo').hidden = drums(); $('kits').hidden = !drums();
    text($('bpm'), String(prefs.bpm));
    for (const b of $('kits').children) press01(b, +b.dataset.v === prefs.kit);
    for (const id of ['slower', 'faster', 'tap', 'kits']) $(id).style.opacity = locked ? 0.4 : '';
    $('beats').disabled = locked || drums();
    if ($('lights').childElementCount !== beats()) $('lights').replaceChildren(...Array.from({ length: beats() }, () => document.createElement('i')));
    for (const b of $('hear').children) { press01(b, b.dataset.v === (drums() ? prefs.hear : prefs.click)); b.hidden = drums() && b.dataset.v === 'silent'; }
    for (const b of $('mode').children) { press01(b, b.dataset.v === prefs.mode); b.disabled = busy(); }
    text($('all'), going() ? 'Stop' : 'Play');
    if (undoSure && (!S.undo || S.undo.kind !== 'loop')) { clearTimeout(undoSure); undoSure = 0; }
    $('undo').disabled = !S.undo; $('undo').classList.toggle('sure', !!undoSure);
    text($('undo').firstElementChild, undoSure ? 'Sure?' : 'Undo');
    text($('undo').lastElementChild, S.undo ? 'track ' + (S.undo.i + 1) + { recording: ' take', dub: ' overdub', loop: ' loop' }[S.undo.kind] : '');
    $('all').disabled = S.tracks.some((t) => t.state === 'recording') || (!going() && !drums() && !S.tracks.some((t) => t.state === 'stopped'));
    T.forEach((t, i) => {
      const s = S.tracks[i].state, cancel = s === 'armed' || s === 'recording';
      press01(t.oct, prefs.tracks[i].oct); press01(t.rev, prefs.tracks[i].rev);
      const has = soundText(i); press01(t.snd, !!has); text(t.snd.lastElementChild, has);
      press01(t.dub, S.tracks[i].dub); t.dub.disabled = s === 'empty' || s === 'armed';
      t.clear.disabled = s === 'empty';
      t.clear.classList.toggle('sure', !!t.sure);
      text(t.clear, cancel ? 'Cancel' : t.sure ? 'Sure?' : 'Clear');
    });
    drawSound();
    press01($('auto'), prefs.auto); text($('auto'), prefs.auto ? 'On' : 'Off');
    const up = S.tracks.map((t, i) => (t.state !== 'empty' && t.lift > 1.12 ? `track ${i + 1} by ${Math.round(20 * Math.log10(t.lift))} dB` : '')).filter(Boolean);
    text($('auto-text'), 'Brings every loop to a good level, however quietly it came in.' + (prefs.auto && up.length ? ' Turned up now: ' + up.join(', ') + '.' : ''));
  }

  const mod = (a, n) => ((a % n) + n) % n;
  const rate = () => (ctx ? ctx.sampleRate : 48000);
  const beatLen = () => 60 * rate() / bpm();
  const lengthText = (len) => (on() ? ((n) => n + (n === 1 ? ' bar' : ' bars'))(Math.round(len / beatLen() / beats())) : (len / rate()).toFixed(1) + ' s');

  // What a track shows at frame f: { look (colour), icon, what, sub, part (of the ring), num }
  function view(i, f) {
    const t = S.tracks[i], o = S.tracks[1 - i], r = t.rec, bar = beatLen() * beats();
    if (t.state === 'armed') {
      if (o.state === 'playing') { const unit = prefs.mode === 'alternate' ? o.len : S.base, from = prefs.mode === 'alternate' ? o.origin : S.origin; return { look: 'waiting', icon: 'rec', what: 'Get ready', sub: 'Records from the top', part: mod(f - from, unit) / unit }; }
      const n = Math.floor((f - (r.start - bar)) / beatLen());
      return { look: 'waiting', num: String(Math.max(0, Math.min(beats() - 1, n)) + 1), what: 'Get ready', sub: '', part: 1 };
    }
    if (t.state === 'recording') {
      const e = Math.max(0, f - r.start), unit = S.base || (on() ? bar : 0);
      const sub = S.base ? 'Loop ' + (Math.floor(e / S.base) + 1) : on() ? 'Bar ' + (Math.floor(e / bar) + 1) : (e / rate()).toFixed(1) + ' s';
      return { look: 'recording', icon: 'stop', what: r.len ? 'Finishing' : 'Recording', sub, part: r.len ? Math.min(1, e / r.len) : unit ? (e % unit) / unit : 1 };
    }
    if (t.state === 'playing') {
      const next = o.pend && o.pend.kind === 'start' && prefs.mode === 'alternate';
      return { look: t.dub ? 'layering' : 'playing', icon: 'stop', what: t.dub ? 'Overdubbing' : next ? 'Last time' : t.pend ? 'Stopping' : 'Playing', sub: lengthText(t.len), part: mod(f - t.origin, t.len) / t.len };
    }
    if (t.state === 'stopped') return { look: t.pend ? 'waiting' : 'stopped', icon: 'play', what: t.pend ? 'Up next' : 'Stopped', sub: lengthText(t.len), part: 0 };
    return { look: 'empty', icon: 'rec', what: 'Record', sub: 'Track ' + (i + 1), part: 0 };
  }

  function draw(now) {
    const live = engine && ctx.state === 'running', f = live ? heard(now) : 0;
    T.forEach((t, i) => {
      const v = view(i, f);
      t.ring.dataset.look = v.look; t.ring.dataset.icon = v.icon || '';
      t.bar.style.strokeDasharray = v.part >= 1 ? 'none' : v.part.toFixed(4) + ' 2';
      text(t.num, v.num || ''); t.num.hidden = !v.num; t.icon.style.display = v.num ? 'none' : '';
      text(t.what, v.what); text(t.sub, v.sub);
    });
    if (on()) { // the light: full on the beat, gone by the middle of it
      let pos = live ? f - S.gridOrigin : now / 1000 * rate();
      if (live && S.base) pos = mod(pos, S.base);
      const b = pos / beatLen(), k = mod(Math.floor(b), beats()), lit = pos < 0 ? 0 : Math.max(0, 1 - 2 * mod(b, 1));
      [...$('lights').children].forEach((el, j) => el.style.setProperty('--lit', j === k ? lit.toFixed(2) : 0));
    }
    const db = level > 0 ? 20 * Math.log10(level) : -100; // -60 to 0 dB across the bar
    $('level').style.height = Math.max(0, Math.min(100, (db + 60) / 0.6)) + '%';
    $('level').style.background = level > 0.95 ? 'var(--bad)' : '';
    requestAnimationFrame(draw);
  }

  /* ---------------- wiring ---------------- */

  function setGrid(change) {
    const was = { ...prefs }, before = gridNow();
    Object.assign(prefs, change); prefs.bpm = Math.max(40, Math.min(240, Math.round(prefs.bpm)));
    const now = gridNow();
    if ((S.base || busy()) && (now.on !== before.on || now.bpm !== before.bpm || now.beats !== before.beats)) {
      Object.assign(prefs, was);
      toast(change.sound === 'drums' && before.on ? `Your loops are at ${before.bpm}, ${before.beats} beats in a bar. No drum loop fits that.` : 'The loops set the tempo now. Clear both to change it.');
      return;
    }
    save(); controls();
    if (drums() && engine) loadKit(prefs.kit).catch(noKit).then(() => send({ do: 'set', grid: gridNow() })); // (the drums first, then the tempo)
    else send({ do: 'set', grid: now });
  }
  const KIT_TEMPOS = Object.keys(KITS).map(Number);
  $('kits').append(...KIT_TEMPOS.map((t) => { const b = document.createElement('button'); b.dataset.v = b.textContent = t; b.onclick = () => setGrid({ kit: t }); return b; }));
  for (const b of $('sound').children) b.onclick = () => {
    const v = b.dataset.v, change = { sound: v };
    // From one to the other the tempo stays, or goes to the nearest there is.
    if (v === 'drums' && prefs.sound === 'click') change.kit = S.base ? (KITS[prefs.bpm] ? prefs.bpm : prefs.kit) : KIT_TEMPOS.reduce((a, t) => (Math.abs(t - prefs.bpm) < Math.abs(a - prefs.bpm) ? t : a));
    if (v === 'click' && prefs.sound === 'drums') { change.bpm = prefs.kit; if (S.base) change.beats = 4; }
    setGrid(change);
  };
  $('beats').onchange = () => setGrid({ beats: +$('beats').value });
  function hold(el, step) { // once, then again and again while it is held
    let timer = 0;
    const stop = () => clearTimeout(timer);
    el.addEventListener('pointerdown', () => { let wait = 400; const go = () => { step(); timer = setTimeout(go, wait); wait = 70; }; go(); });
    for (const e of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(e, stop);
    el.addEventListener('click', (e) => { if (e.detail === 0) step(); });
  }
  hold($('slower'), () => setGrid({ bpm: prefs.bpm - 1 }));
  hold($('faster'), () => setGrid({ bpm: prefs.bpm + 1 }));
  let taps = [];
  $('tap').addEventListener('pointerdown', (e) => {
    if (taps.length && e.timeStamp - taps[taps.length - 1] > 2000) taps = [];
    taps.push(e.timeStamp); taps = taps.slice(-6);
    if (taps.length > 1) setGrid({ bpm: 60000 * (taps.length - 1) / (taps[taps.length - 1] - taps[0]) });
  });
  for (const b of $('hear').children) b.onclick = () => { const k = drums() ? 'hear' : 'click'; prefs[k] = b.dataset.v; save(); send({ do: 'set', [k]: prefs[k] }); controls(); };
  for (const b of $('mode').children) b.onclick = () => { prefs.mode = b.dataset.v; save(); send({ do: 'set', mode: prefs.mode }); controls(); };
  $('all').onclick = all;
  $('undo').onclick = undo;
  $('input').onclick = () => { connect(); };

  $('gear').onclick = () => { $('cal-text').textContent = ''; showDelay(); $('settings').showModal(); };
  $('close').onclick = () => $('settings').close();
  $('fx-close').onclick = () => $('fx').close();
  $('fx').addEventListener('click', (e) => { if (e.target === $('fx') && e.detail) { const r = $('fx').getBoundingClientRect(); if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right) $('fx').close(); } }); // (a tap beside it)
  for (const b of $('voice').children) b.onclick = () => setTrack(shown, { sound: b.dataset.v });
  $('settings').addEventListener('close', () => { if (S.calibrating) send({ do: 'endCalibrate' }); });
  [0, 1].forEach((i) => { const v = $('vol' + i); v.value = prefs.tracks[i].vol ?? 100; v.oninput = () => { prefs.tracks[i].vol = +v.value; save(); send(trackNow(i)); }; });
  for (const k of ['clickVol', 'drumVol']) { $(k).value = prefs[k]; $(k).oninput = () => { prefs[k] = +$(k).value; save(); send({ do: 'set', [k]: prefs[k] / 100 }); }; }
  $('auto').onclick = () => { prefs.auto = !prefs.auto; save(); send({ do: 'set', auto: prefs.auto }); controls(); };
  $('beats').value = prefs.beats;
  $('device').append(new Option('USB if plugged in', ''));
  $('device').onchange = () => { prefs.device = $('device').value; save(); if (!busy()) connect(); };
  $('less').onclick = () => setDelay(delay().s - 0.005);
  $('more').onclick = () => setDelay(delay().s + 0.005);
  $('calibrate').onclick = async () => {
    if (busy() || going()) { $('cal-text').textContent = 'Press Stop first.'; return; }
    try { await connect(); } catch { return; }
    if (!input) return;
    $('cal-text').textContent = 'Four clicks to get ready, then play one short note on each of the next eight.';
    send({ do: 'calibrate' });
  };

  // Keys, for a laptop or a Bluetooth page-turning pedal: 1 and 2 (or back and forward) are the tracks, space is Play/Stop, U is Undo.
  const KEYS = { 1: 0, 2: 1, PageUp: 0, PageDown: 1, ArrowLeft: 0, ArrowRight: 1 };
  window.addEventListener('keydown', (e) => {
    if ($('settings').open || $('fx').open || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key in KEYS) { e.preventDefault(); press(KEYS[e.key], e.timeStamp); }
    else if (e.key === 'u' || e.key === 'U') undo();
    else if (e.key === ' ') { e.preventDefault(); if (!$('all').disabled) all(); }
  });
  window.addEventListener('keyup', (e) => { if (e.key === ' ' && !$('settings').open && !$('fx').open) e.preventDefault(); }); // (or it would also press the button last touched)

  // The screen stays on while the app is open.
  const stayOn = () => { if (navigator.wakeLock && document.visibilityState === 'visible') navigator.wakeLock.request('screen').catch(() => {}); };
  document.addEventListener('visibilitychange', () => { stayOn(); if (ctx && document.visibilityState === 'visible') ctx.resume(); });
  // The first touch anywhere starts the sound; if the input was allowed before, it is opened too.
  window.addEventListener('pointerdown', async () => {
    stayOn();
    let known = SIM;
    try { known = known || (await navigator.permissions.query({ name: 'microphone' })).state === 'granted'; } catch { /* asks when needed */ }
    if (known) connect().catch(() => {}); else start().catch(() => {});
  }, { once: true, capture: true });

  if (SIM) window.looper = { get state() { return S; }, get ctx() { return ctx; }, get engine() { return engine; }, heard, delay };
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  controls();
  requestAnimationFrame(draw);
})();
