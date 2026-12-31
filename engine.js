// The looper itself: records, loops, clicks, and the live effects. It runs on the audio thread (an AudioWorklet), so everything is counted
// in samples ("frames") of one clock and nothing can drift. app.js only sends it button presses and draws its state.
//
// Two clocks to keep apart:
//   - a frame f that is played now is heard a little later, and what the player plays along to it arrives later still.
//     `latency` is that whole trip, out and back in. So what was played "at" frame f is found in the input at f + latency.
//   - a press is stamped with the frame the player was hearing when they pressed (`at`), a little in the past.
// Because a press lies in the past, a loop that starts "now" is joined a few milliseconds in: it stays in time.

const MAX_SEC = 120;      // longest loop
const RING_SEC = 4;       // how much of the input is always kept, for presses that come a little late
const SEAM = Math.round(0.015 * sampleRate);   // the end of a loop fades into what was played just before its start
const RAMP = 1 / (0.004 * sampleRate);         // fade of a track going on or off, per sample
const FLIP = 1 / (0.015 * sampleRate);         // fade between a loop and its octave up
const GRACE = Math.round(0.15 * sampleRate);   // a press this late still counts for the boundary just passed
const LEAD = Math.round(0.1 * sampleRate);     // before the first click of a count-in
const WARM = Math.round(0.12 * sampleRate);     // the octave's filters start on the input this long before the loop
const EASE = Math.round(0.005 * sampleRate);     // an undone layer goes over this many samples
const KEEP = 20e6;                             // samples of overdubs kept for undo, all together (160 MB)
const MIN_LEN = Math.round(0.5 * sampleRate);

/* ---------------- octave up ---------------- */

// Doubles every note of a chord, not just single notes. The sound is split into narrow bands, each holding about one
// partial; in each, the wave's angle is doubled (z squared, at its old level). The idea is from E. Thuillier's
// "Real-Time Polyphonic Octave Doubling for the Guitar" (2016). That one has to answer at once; a loop does not, so the
// filters here are symmetrical (two running averages in a row): they look as far ahead as back, which keeps every band
// in step with its neighbours and the attack of a note where it was. The price is a fixed delay, OCT_DELAY, taken off
// again when the loop is written. It works at a third of the sample rate, for speed: 30 Hz to 2.6 kHz in, 5.2 kHz out.
const SLOW = Math.max(1, Math.floor(sampleRate / 14000)), SLOW_RATE = sampleRate / SLOW, TAPS = 12 * SLOW;
const WIDTH = (f) => 26 + 0.09 * f, STEP = 0.5; // Hz from the middle of a band to where it hears nothing; bands per width
const BANDS = (() => { const l = []; for (let f = 30; f < 2600; f += STEP * WIDTH(f)) l.push({ f, m: Math.round(SLOW_RATE / WIDTH(f)) }); return l; })();
const REACH = Math.max(...BANDS.map((b) => b.m)) - 1; // the delay of the narrowest band, in slow samples
const OCT_DELAY = REACH * SLOW + TAPS - 1;
const FIR = (() => { // low-pass for the way down and the way up, at 0.45 of the slow rate
  const h = Float64Array.from({ length: TAPS }, (_, i) => { const x = (i - (TAPS - 1) / 2) * 0.9 / SLOW, w = 2 * Math.PI * (i + 0.5) / TAPS; return (x ? Math.sin(Math.PI * x) / (Math.PI * x) : 1) * (0.42 - 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w)); });
  const sum = h.reduce((a, b) => a + b, 0);
  return h.map((v) => v / sum);
})();

class OctaveUp {
  constructor() {
    this.bands = BANDS.map(({ f, m }) => ({ m, cr: Math.cos(2 * Math.PI * f / SLOW_RATE), ci: -Math.sin(2 * Math.PI * f / SLOW_RATE), br: Math.cos(2 * Math.PI * f * (m - 1) / SLOW_RATE), bi: Math.sin(2 * Math.PI * f * (m - 1) / SLOW_RATE), a: new Float64Array(2 * m), b: new Float64Array(2 * m), s: new Float64Array(6), k: 0 }));
    this.hist = new Float64Array(TAPS); this.slowHist = new Float64Array(TAPS / SLOW); this.sum = new Float64Array(2048);
    this.xs = new Float64Array(1024);
    this.reset();
  }
  reset() {
    for (const o of this.bands) { o.a.fill(0); o.b.fill(0); o.s.fill(0); o.s[0] = 1; o.k = 0; }
    this.hist.fill(0); this.slowHist.fill(0); this.sum.fill(0);
    this.phase = 0; this.t = 0;
  }
  // x: input, y: output, n samples (1024 at most)
  run(x, y, n) {
    const { hist, slowHist, sum, xs } = this, R = SLOW, start = this.phase, t0 = this.t;
    let m = 0;
    for (let i = 0, ph = start; i < n; i++) {
      hist.copyWithin(0, 1); hist[TAPS - 1] = x[i];
      if (ph === 0) { let v = 0; for (let j = 0; j < TAPS; j++) v += hist[j] * FIR[j]; xs[m++] = v; }
      ph = ph + 1 === R ? 0 : ph + 1;
    }
    for (const o of this.bands) {
      const { a, b, s, cr, ci, m: len } = o, scale = STEP * 2 / (len * len);
      let [wr, wi, ar, ai, br, bi] = s, k = o.k;
      for (let i = 0, at = t0 + REACH - (len - 1); i < m; i++, at++) {
        const v = xs[i], pr = v * wr, pi = v * wi; // turned down to 0 Hz
        ar += pr - a[k]; ai += pi - a[k + 1]; a[k] = pr; a[k + 1] = pi;
        br += ar - b[k]; bi += ai - b[k + 1]; b[k] = ar; b[k + 1] = ai;
        k += 2; if (k === 2 * len) k = 0;
        // (wr, wi) has moved on by len - 1 samples since the middle of what is in the averages
        const rr = br * br - bi * bi, ii = 2 * br * bi, mag = Math.sqrt(br * br + bi * bi) + 1e-12;
        const er = wr * o.br - wi * o.bi, ei = wr * o.bi + wi * o.br; // the turn at the middle
        const ur = er * er - ei * ei, ui = -2 * er * ei;               // back up, at twice the speed
        sum[at & 2047] += scale * (rr * ur - ii * ui) / mag;
        const nr = wr * cr - wi * ci; wi = wr * ci + wi * cr; wr = nr;
      }
      const fix = 1 / Math.sqrt(wr * wr + wi * wi);
      s[0] = wr * fix; s[1] = wi * fix; s[2] = ar; s[3] = ai; s[4] = br; s[5] = bi; o.k = k;
    }
    for (let i = 0, ph = start; i < n; i++) {
      if (ph === 0) { const p = this.t++ & 2047; slowHist.copyWithin(0, 1); slowHist[slowHist.length - 1] = sum[p]; sum[p] = 0; }
      let v = 0;
      for (let j = 0, q = slowHist.length - 1; q >= 0; j += R, q--) v += slowHist[q] * FIR[j + ph];
      y[i] = v * R;
      ph = ph + 1 === R ? 0 : ph + 1;
    }
    this.phase = (start + n) % R;
  }
}

/* ---------------- effects ---------------- */

// Light enough to run live, both tracks at once. In the order they are applied; each has one knob, `amt`, 0 to 1.
//   drive: overdrive, then a little less treble      wah: a filter that opens the harder a note is played
//   filter: low-pass, 120 Hz to 6 kHz                chorus: a second, wavering copy on each side
//   tremolo: the level pulsing twice a beat          echo: repeats, three quarters of a beat apart
const EFFECTS = ['drive', 'wah', 'filter', 'chorus', 'tremolo', 'echo'];

// A state-variable filter (A. Simper's), for two channels. After run(), lp and bp are its low-pass and band-pass outputs.
class Filter {
  constructor() { this.s = new Float64Array(4); this.tune(1000, 1); }
  reset() { this.s.fill(0); }
  tune(f, k) { const g = Math.tan(Math.PI * Math.min(f, 0.4 * sampleRate) / sampleRate); this.k = k; this.a1 = 1 / (1 + g * (g + k)); this.a2 = g * this.a1; this.a3 = g * this.a2; }
  run(v0, c) {
    const { s, a1, a2, a3 } = this, v3 = v0 - s[c + 2], v1 = a1 * s[c] + a2 * v3, v2 = s[c + 2] + a2 * s[c] + a3 * v3;
    s[c] = 2 * v1 - s[c]; s[c + 2] = 2 * v2 - s[c + 2];
    this.bp = v1; this.lp = v2;
  }
}

class Effects {
  constructor() {
    this.set = Object.fromEntries(EFFECTS.map((k) => [k, { on: false, amt: 0.5 }])); // what is asked for
    this.mix = Object.fromEntries(EFFECTS.map((k) => [k, 0]));                       // how far each is faded in
    this.amt = Object.fromEntries(EFFECTS.map((k) => [k, 0.5]));                     // the knobs, following smoothly
    this.low = new Filter(); this.wah = new Filter();
    this.tone = new Float64Array(2);
    this.wave = [0, 1].map(() => new Float32Array(2048)); this.at = 0; this.turn = 0;
    this.echo = [0, 1].map(() => new Float32Array(2 * sampleRate)); this.echoAt = 0;
    this.env = 0; this.top = 0.02; this.silent = Infinity;
  }
  reset() { this.low.reset(); this.wah.reset(); this.tone.fill(0); for (const b of [...this.wave, ...this.echo]) b.fill(0); this.env = 0; this.top = 0.02; }

  // l, r: n samples, changed in place. beat: its length in samples; pos: where in the beats the first sample is.
  run(l, r, n, beat, pos) {
    const { set, mix, amt, low, wah, tone } = this, io = [l, r];
    let any = false, loud = false;
    for (const k of EFFECTS) if (set[k].on || mix[k] > 0) any = true;
    for (let i = 0; i < n && !loud; i++) loud = Math.abs(l[i]) > 1e-6 || Math.abs(r[i]) > 1e-6;
    if (loud) this.silent = 0; else if (this.silent < Infinity && (this.silent += n) > 12 * sampleRate) { this.reset(); this.silent = Infinity; } // (the echoes have died away)
    if (!any && this.silent > 12 * sampleRate) return;
    const from = {};
    for (const k of EFFECTS) { from[k] = mix[k]; mix[k] = set[k].on ? Math.min(1, mix[k] + n * FLIP) : Math.max(0, mix[k] - n * FLIP); amt[k] += (set[k].amt - amt[k]) * 0.05; }
    if (this.silent === Infinity) return;
    const fade = (k, i) => from[k] + (mix[k] - from[k]) * (i + 1) / n, off = (k) => !from[k] && !mix[k];

    if (!off('drive')) {
      const g = 1.5 * Math.pow(25, amt.drive), even = 0.35 / Math.tanh(0.35 * g), soft = 1 - Math.exp(-2 * Math.PI * 3500 / sampleRate);
      for (let c = 0; c < 2; c++) for (let i = 0, x = io[c]; i < n; i++) { const m = fade('drive', i); tone[c] += (even * Math.tanh(g * x[i]) - tone[c]) * soft; x[i] += (tone[c] - x[i]) * m; }
    }
    if (!off('wah')) {
      const up = 1 - Math.exp(-1 / (0.004 * sampleRate)), down = 1 - Math.exp(-1 / (0.14 * sampleRate)), sag = Math.exp(-1 / (10 * sampleRate)), octaves = 1.5 + 3 * amt.wah;
      for (let i = 0; i < n; i++) {
        const a = Math.max(Math.abs(l[i]), Math.abs(r[i])), m = fade('wah', i);
        this.env += (a - this.env) * (a > this.env ? up : down);
        this.top = Math.max(this.env, 0.02, this.top * sag);
        if ((i & 15) === 0) wah.tune(180 * Math.pow(2, octaves * this.env / this.top), 0.28);
        for (let c = 0; c < 2; c++) { const x = io[c]; wah.run(x[i], c); x[i] += (1.2 * wah.bp + 0.7 * wah.lp - x[i]) * m; }
      }
    } else { this.env = 0; }
    if (!off('filter')) {
      low.tune(120 * Math.pow(2, 5.7 * amt.filter), 0.9);
      for (let i = 0; i < n; i++) { const m = fade('filter', i); for (let c = 0; c < 2; c++) { const x = io[c]; low.run(x[i], c); x[i] += (low.lp - x[i]) * m; } }
    }
    { // always kept filled while something sounds, so that it can come in at any time
      const on = !off('chorus'), step = 2 * Math.PI * 0.8 / sampleRate, mid = 0.010 * sampleRate, deep = (0.0008 + 0.004 * amt.chorus) * sampleRate;
      for (let i = 0; i < n; i++) {
        this.at = (this.at + 1) & 2047; this.turn += step;
        const s = on ? Math.sin(this.turn) * deep : 0, m = on ? fade('chorus', i) : 0;
        for (let c = 0; c < 2; c++) {
          const x = io[c], b = this.wave[c];
          b[this.at] = x[i];
          if (on) { const q = this.at + 2048 - mid + (c ? s : -s), j = Math.floor(q), w = q - j; x[i] += (0.75 * x[i] + 0.65 * (b[j & 2047] * (1 - w) + b[(j + 1) & 2047] * w) - x[i]) * m; }
        }
      }
      if (this.turn > 1e3) this.turn %= 2 * Math.PI;
    }
    if (!off('tremolo')) for (let i = 0; i < n; i++) { const g = 1 - fade('tremolo', i) * amt.tremolo * (0.5 - 0.5 * Math.cos(4 * Math.PI * (pos + i / beat))); l[i] *= g; r[i] *= g; }
    { // turned off, it takes in nothing new and the repeats die away
      const size = this.echo[0].length, back = Math.min(size - 1, Math.round(0.75 * beat)), feed = 0.25 + 0.35 * amt.echo, loudness = 0.25 + 0.6 * amt.echo;
      for (let i = 0; i < n; i++) {
        const m = fade('echo', i), p = this.echoAt, q = p >= back ? p - back : p - back + size;
        for (let c = 0; c < 2; c++) { const x = io[c], b = this.echo[c], e = b[q]; b[p] = x[i] * m + e * feed; x[i] += e * loudness; }
        this.echoAt = p + 1 === size ? 0 : p + 1;
      }
    }
  }
}

/* ---------------- the looper ---------------- */

const mod = (a, n) => ((a % n) + n) % n;
// How much to turn a new loop up. The Mustang can send a bass 30 dB below full: its louder moments (loud: the level of
// each tenth of a second) are brought to LOUD, as far as its peak allows. Never down, and what is next to silence stays that.
const PART = Math.round(0.1 * sampleRate), LOUD = 0.12, TOP = 0.9, MOST = 40;
function lift(loud, peak) {
  if (peak < 0.002 || !loud.length) return 1;
  const l = loud.slice().sort((a, b) => a - b)[Math.floor(0.9 * (loud.length - 1))];
  return Math.max(1, Math.min(MOST, LOUD / (l + 1e-9), TOP / peak));
}

function tick(freq, peak) { // the click of the other apps: a square wave, 45 ms
  const n = Math.round(0.05 * sampleRate), out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate, env = t < 0.002 ? t / 0.002 : Math.pow(0.0005, (t - 0.002) / 0.043);
    out[i] = peak * env * ((t * freq) % 1 < 0.5 ? 1 : -1);
  }
  return out;
}

class Looper extends AudioWorkletProcessor {
  constructor() {
    super();
    const max = Math.round(MAX_SEC * sampleRate);
    this.ring = new Float32Array(Math.round(RING_SEC * sampleRate));
    // state: empty, armed (recording is about to start), recording, playing, stopped.
    // origin: a frame at which the loop is at its start. pend: a start or stop waiting for its moment.
    this.tracks = [0, 1].map(() => ({
      state: 'empty', len: 0, origin: 0, pend: null, rec: null,
      buf: new Float32Array(max), octBuf: new Float32Array(max),
      want: false, // overdub as soon as it plays
      lift: 1, liftNow: 1, peak: 0, // lift: what brings the loop to a good level (see lift()), if `auto` is on; peak: of the recording
      gain: 0, vol: 1, volNow: 1, oct: false, octNow: 0, rev: false, revNow: 0,
      // sound: natural, or what sounds.js makes of the loop: pad or synth. alt: the last one made { l, r, sound, key };
      // old: the one before, fading out (swap); job: one being made; edits: counts the changes to the loop.
      sound: 'natural', alt: null, altNow: 0, old: null, swap: 0, job: null, edits: 0, again: 0, took: 0,
      fx: new Effects(), l: new Float32Array(1024), r: new Float32Array(1024),
    }));
    this.jobs = 0; this.auto = false; this.limit = 0;
    this.mixL = new Float32Array(1024); this.mixR = new Float32Array(1024);
    this.octaves = [0, 1, 2].map(() => new OctaveUp()); // lent to a recording or an overdub until its last sound is in
    this.past = [];       // what was recorded, oldest first, for undo: { t, kind: 'loop' } or { t, kind: 'dub', and what it added }
    this.undone = [];     // overdubs on their way out
    this.dubs = [];       // overdubs: the one going on, and any whose end is still on its way in
    this.octX = new Float32Array(512); this.octY = new Float32Array(512);
    this.base = 0;        // the interval: the length of the first loop. Every other loop is this long, or 2, 3... times
    this.origin = 0;      // a frame at which the interval starts
    this.gridOrigin = 0;  // a frame at which a bar of the metronome starts
    this.mode = 'blend';
    this.grid = { on: false, bpm: 100, beats: 4, sound: 'click' }; // sound: click or drums
    this.drums = {};      // drum loops by tempo: { l, r, n (samples), beats, gain }
    this.drumming = false; // the drummer is playing (or would be, were the sound drums)
    this.drumShift = 0;   // the beat of the drum loop at gridOrigin
    this.drumAt = null; this.drumL = this.drumR = this.tailL = this.tailR = 0; // where the drums were, and what is left of a cut
    this.hear = 'always'; this.drumVol = 1;
    this.click = 'first'; this.clickVol = 1;
    this.latency = Math.round(0.06 * sampleRate);
    this.last = 0;        // the track started last
    this.ticks = [tick(990, 0.2), tick(1760, 0.32)];
    this.voice = null;
    this.cal = null;
    this.peak = 0; this.meterAt = 0;
    this.dirty = true;
    this.port.onmessage = (e) => { const m = e.data; this[m.do](m); this.dirty = true; };
  }

  /* ---- helpers ---- */

  get spb() { return 60 * sampleRate / this.grid.bpm; }
  get bar() { return this.spb * this.grid.beats; }
  get recording() { return this.tracks.find((t) => t.state === 'armed' || t.state === 'recording'); }
  get idle() { return !this.recording && !this.tracks.some((t) => t.state === 'playing'); }
  get drum() { return this.grid.on && this.grid.sound === 'drums' ? this.drums[this.grid.bpm] : null; }
  dub(t) { return this.dubs.find((d) => d.t === t && (d.end === null || d.end > currentFrame)); }
  borrow() { const o = this.octaves.find((x) => !x.lent); if (o) { o.lent = true; o.reset(); } return o; }
  say(text) { this.port.postMessage({ type: 'say', text }); }
  heard(at) { return Math.max(currentFrame - sampleRate / 2, Math.min(currentFrame, Math.round(at))); }

  // The first multiple of `unit` from `from` that is at or after `at` (or was passed only just before it).
  boundary(at, from, unit) { return from + Math.ceil((at - GRACE - from) / unit) * unit; }

  // The same for bars. With a loop they are counted inside it, so rounding never adds up.
  nextBar(at) {
    if (!this.base) return Math.round(this.boundary(at, this.gridOrigin, this.bar));
    const loop = this.gridOrigin + Math.floor((at - this.gridOrigin) / this.base) * this.base, bars = Math.max(1, Math.round(this.base / this.bar));
    const j = Math.max(0, Math.ceil((at - loop - GRACE) / this.bar));
    return j >= bars ? loop + this.base : loop + Math.round(j * this.bar);
  }

  // Beats of the drums at frame f. Below 0 during a count-in: they come in when the recording does.
  beatsAt(f) {
    const { spb, base } = this, w = f - this.gridOrigin, loops = base ? Math.floor(w / base) : 0;
    return this.drumShift + loops * Math.round(base / spb) + (w - loops * base) / spb;
  }
  // Bars are counted from frame `at` from now on, and the drummer plays on without noticing.
  regrid(at) { this.drumShift = Math.round(this.beatsAt(at)); this.gridOrigin = at; }

  // The first beat at or after frame f.
  nextBeat(f) {
    const { spb, base } = this;
    if (f <= this.gridOrigin) return { at: this.gridOrigin, one: true };
    const loop = base ? this.gridOrigin + Math.floor((f - this.gridOrigin) / base) * base : this.gridOrigin;
    const j = Math.max(0, Math.ceil((f - loop - 0.5) / spb));
    if (base && j >= Math.round(base / spb)) return { at: loop + base, one: true };
    return { at: loop + Math.round(j * spb), one: j % this.grid.beats === 0 };
  }

  /* ---- messages ---- */

  set(m) { // settings: anything but the grid can change at any time
    if (m.click) this.click = m.click;
    if (m.clickVol !== undefined) this.clickVol = m.clickVol;
    if (m.latency !== undefined) this.latency = Math.round(m.latency * sampleRate);
    if (m.hear) this.hear = m.hear;
    if (m.auto !== undefined) this.auto = m.auto;
    if (m.drumVol !== undefined) this.drumVol = m.drumVol;
    if (m.grid) {
      const g = this.grid, same = g.on === m.grid.on && g.bpm === m.grid.bpm && g.beats === m.grid.beats, free = !this.base && !this.recording;
      if (same || free) {
        if (m.grid.sound === 'drums' && g.sound !== 'drums') this.drumming = !this.idle;
        this.grid = m.grid;
        if (!same) { this.gridOrigin = currentFrame + LEAD; this.drumShift = 0; }
      }
    }
    if (m.track !== undefined) {
      const t = this.tracks[m.track];
      for (const k of ['oct', 'rev', 'vol', 'sound']) if (m[k] !== undefined) t[k] = m[k];
      if (m.fx) for (const k of EFFECTS) if (m.fx[k]) t.fx.set[k] = m.fx[k];
    }
    if (m.mode && m.mode !== this.mode && !this.recording) {
      const [a, b] = this.tracks;
      this.mode = m.mode;
      a.pend = b.pend = null;
      if (m.mode === 'alternate' && a.state === 'playing' && b.state === 'playing') { // only one can go on: the one started last
        const out = this.tracks[1 - this.last];
        out.pend = { kind: 'stop', at: this.boundary(currentFrame, this.origin, this.base) };
      }
    }
  }

  addDrum({ bpm, l, r, beats, gain }) { this.drums[bpm] = { l, r, n: l.length, beats, gain }; }

  press({ i, at }) {
    const t = this.tracks[i], o = this.tracks[1 - i], alt = this.mode === 'alternate';
    if (this.cal) return;
    at = this.heard(at);
    if (t.state === 'empty') { if (this.recording) this.say('Finish the other track first.'); else this.record(i, at); }
    else if (t.state === 'armed') this.cancel(t);
    else if (t.state === 'recording') this.close(t, at);
    else if (alt && t.state === 'playing' && o.state === 'armed') this.cancel(o);
    else if (this.dub(t)) this.finish(this.dub(t), at);                                        // the layer is done, the loop goes on
    else if (t.pend) { t.pend = null; t.want = false; if (alt) o.pend = null; }                        // changed their mind
    else if (alt && o.pend && o.pend.kind === 'start') { o.pend = null; }
    else if (t.state === 'playing') t.pend = { kind: 'stop', at: this.grid.on ? this.nextBar(at) : currentFrame };
    else if (this.recording && (alt || o.state === 'armed')) this.say('Finish the other track first.');
    else this.start(i, at);
  }

  // Overdub: a new layer on a loop, for as many times round as it takes.
  overdub({ i, at }) {
    const t = this.tracks[i], o = this.tracks[1 - i], d = this.dub(t);
    if (this.cal || t.state === 'empty' || t.state === 'armed') return;
    at = this.heard(at);
    if (d) this.finish(d, at);
    else if (t.want) t.want = false;
    else if (o.state === 'armed' || o.state === 'recording') this.say('Finish the other track first.');
    else if (t.state === 'playing') this.layer(t, at);
    else { // once it plays
      t.want = true; o.want = false;
      if (t.state === 'recording') this.close(t, at); else if (!t.pend) this.start(i, at);
    }
  }

  finish(d, at) { d.end = Math.max(at, d.from + d.got); } // (what is already in stays)

  layer(t, from) {
    for (const d of this.dubs) if (d.end === null || d.end > from) d.end = Math.max(from, d.from); // (one at a time)
    const oct = this.borrow();
    t.want = false;
    if (!oct) return;
    const past = { t, kind: 'dub', dry: new Float32Array(t.len), wet: new Float32Array(t.len) };
    this.dubs.push({ t, from, end: null, origin: t.origin, lat: this.latency, got: 0, oct, past });
    this.past.push(past);
    let size = this.past.reduce((a, p) => a + (p.dry ? p.dry.length : 0), 0);
    while (size > KEEP && this.past[0] !== past) { const p = this.past.shift(); if (p.dry) size -= p.dry.length; }
  }

  start(i, at) {
    const t = this.tracks[i], o = this.tracks[1 - i];
    this.last = i;
    if (this.idle && this.drum && this.drumming) { // to the drummer's next bar
      const b = this.nextBar(at);
      if (this.mode === 'alternate') o.pend = null;
      t.pend = { kind: 'start', at: b, origin: b };
    } else if (this.idle) this.begin([t]);
    else if (this.mode === 'alternate') { // when the other one gets to its end
      const b = this.boundary(at, o.origin, o.len);
      o.pend = { kind: 'stop', at: b };
      t.pend = { kind: 'start', at: b, origin: b };
    } else t.pend = { kind: 'start', at: this.grid.on ? this.nextBar(at) : currentFrame }; // joins where it would have been by now
  }

  begin(tracks) { // from silence: from the top
    this.origin = this.gridOrigin = currentFrame; this.drumShift = 0; this.drumming = true;
    for (const t of this.tracks) t.origin = currentFrame;
    for (const t of tracks) { t.state = 'playing'; t.pend = null; }
  }

  record(i, at) {
    const t = this.tracks[i], o = this.tracks[1 - i], unit = this.base || (this.grid.on ? this.bar : 0);
    let start = at;
    const alt = this.mode === 'alternate';
    if (alt && o.pend && o.pend.kind === 'start') o.pend = null;
    if (o.state === 'playing') {
      start = alt ? this.boundary(at, o.origin, o.len) : this.boundary(at, this.origin, this.base);
      if (alt) o.pend = { kind: 'stop', at: start };
    } else if (this.grid.on && this.drum && this.drumming && this.beatsAt(at) >= 0) start = this.nextBar(at); // the drums are the count-in
    else if (this.grid.on) { // a bar of count-in
      start = currentFrame + LEAD + Math.round(this.bar);
      this.gridOrigin = start - Math.round(this.bar); this.drumShift = -this.grid.beats;
    }
    const max = t.buf.length, oct = this.borrow(), drummed = this.drumming;
    if (!oct) return;
    this.last = i;
    this.drumming = true;
    for (const d of this.dubs) if (d.end === null) d.end = Math.max(start, d.from + d.got);
    t.state = 'armed'; t.pend = null; t.gain = 0; t.alt = t.old = null; t.altNow = 0; t.want = o.want = false;
    t.rec = {
      start, oct, drummed, len: 0, lat: this.latency,
      limit: unit ? Math.round(Math.max(1, Math.floor(max / unit)) * unit) : max,
      got: -SEAM, pre: new Float32Array(SEAM),               // next sample to copy (0 = the start of the loop), and those before it
      peak: 0, sum: 0, loud: [],                             // how loud it is so far
      octGot: -WARM, octPre: new Float32Array(SEAM),
    };
  }

  // Stop was pressed: the loop's length is the nearest whole number of intervals (or bars, for the first with a metronome).
  close(t, at) {
    const r = t.rec, played = at - r.start, unit = this.base || (this.grid.on ? this.bar : 0);
    if (r.len) return;
    r.len = Math.min(r.limit, unit ? Math.round(Math.max(1, Math.round(played / unit)) * unit) : Math.max(MIN_LEN, played));
  }

  cancel(t) {
    const o = this.tracks[1 - this.tracks.indexOf(t)];
    if (this.mode === 'alternate' && o.pend && o.pend.kind === 'stop') o.pend = null; // (it was making way for this one)
    if (t.rec) { t.rec.oct.lent = false; if (t.state !== 'playing' && o.state !== 'playing') this.drumming = t.rec.drummed; }
    for (const d of this.dubs) if (d.t === t) d.oct.lent = false;
    for (const k of ['dubs', 'past', 'undone']) this[k] = this[k].filter((d) => d.t !== t);
    t.state = 'empty'; t.rec = null; t.pend = null; t.want = false; t.job = null; t.edits++;
    this.tidy();
  }

  // Undo the last recording: one still going on, else the last overdub (all its rounds), else the last loop.
  undo() {
    const t = this.recording, p = this.past[this.past.length - 1];
    if (t) this.cancel(t);
    else if (p && p.kind === 'loop') this.cancel(p.t);
    else if (p) {
      this.past.pop();
      for (const d of this.dubs) if (d.past === p) d.oct.lent = false;
      this.dubs = this.dubs.filter((d) => d.past !== p);
      this.undone.push({ ...p, at: currentFrame, from: p.t.state === 'playing' ? mod(currentFrame - p.t.origin, p.t.len) : 0, k: 0 });
    }
  }

  // Take an undone overdub out again, a piece at a time to never keep the sound waiting: from where the loop is playing
  // on, so it is gone at once. It eases out, and what that leaves behind goes when the loop has moved on.
  remove(u, now) {
    const { t, dry, wet, from } = u, len = t.len, to = Math.min(u.k + 20000, now > u.at + 2 * EASE ? len + EASE : len);
    for (; u.k < to; u.k++) {
      const p = (from + u.k) % len, w = u.k < EASE ? (u.k + 1) / (EASE + 1) : u.k < len ? 1 : 1 - (u.k - len + 1) / (EASE + 1);
      t.buf[p] -= dry[p] * w; t.octBuf[p] -= wet[p] * w;
    }
    if (u.k === len + EASE) { this.undone = this.undone.filter((x) => x !== u); t.edits++; }
  }

  clear({ i }) { this.cancel(this.tracks[i]); }
  tidy() { if (this.tracks.every((t) => t.state === 'empty')) this.base = 0; }

  stopAll() {
    if (this.tracks.some((t) => t.state === 'recording')) return;
    for (const t of this.tracks) { if (t.state === 'armed') this.cancel(t); if (t.state === 'playing') t.state = 'stopped'; t.pend = null; t.want = false; }
    this.drumming = false;
  }

  playAll() {
    if (!this.idle || this.cal || (this.drum && this.drumming)) return;
    const full = this.tracks.filter((t) => t.state === 'stopped');
    if (full.length) this.begin(this.mode === 'blend' ? full : [full.includes(this.tracks[this.last]) ? this.tracks[this.last] : full[0]]);
    else if (this.drum) this.begin([]); // the drummer alone
  }

  // Four clicks to get ready, then eight to play along to. app.js finds the notes in what comes back.
  calibrate() {
    if (!this.idle || this.cal || (this.drum && this.drumming)) return;
    const beat = Math.round(0.6 * sampleRate);
    this.cal = { start: currentFrame + 2 * LEAD, beat, data: new Float32Array(beat * 13) };
  }
  endCalibrate() { this.cal = null; }

  /* ---- audio ---- */

  // Copy what has arrived of a recording into its loop, dry and an octave up.
  take(t, end) {
    const r = t.rec, { ring } = this, n = ring.length, zero = r.start + r.lat; // the input frame of the loop's first sample
    const stop = Math.min(end - zero, r.len || r.limit);
    for (; r.got < stop; r.got++) {
      const v = ring[mod(zero + r.got, n)];
      if (r.got < 0) { r.pre[r.got + SEAM] = v; continue; }
      t.buf[r.got] = v;
      r.peak = Math.max(r.peak, Math.abs(v)); r.sum += v * v;
      if ((r.got + 1) % PART === 0) { r.loud.push(Math.sqrt(r.sum / PART)); r.sum = 0; }
    }
    const octStop = Math.min(end - zero, (r.len || r.limit) + OCT_DELAY, r.octGot + 512), k = octStop - r.octGot; // (at most 512 at a time, to never keep the sound waiting)
    if (k > 0) {
      for (let i = 0; i < k; i++) this.octX[i] = ring[mod(zero + r.octGot + i, n)];
      r.oct.run(this.octX, this.octY, k);
      for (let i = 0; i < k; i++) {
        const p = r.octGot + i - OCT_DELAY;
        if (p >= 0) t.octBuf[p] = this.octY[i]; else if (p >= -SEAM) r.octPre[p + SEAM] = this.octY[i];
      }
      r.octGot = octStop;
    }
    if (t.state === 'playing' && r.got >= r.len && r.octGot >= r.len + OCT_DELAY) { // all in: join the end to the start
      for (let i = 0; i < SEAM; i++) {
        const w = Math.sin(Math.PI / 2 * (i + 1) / (SEAM + 1)) ** 2, p = r.len - SEAM + i;
        t.buf[p] = t.buf[p] * (1 - w) + r.pre[i] * w;
        t.octBuf[p] = t.octBuf[p] * (1 - w) + r.octPre[i] * w;
      }
      r.oct.lent = false;
      t.rec = null; t.edits++;
    }
  }

  // The same for an overdub: added to what is there, faded in and out.
  add(d, end) {
    const { ring, octX, octY } = this, { t, from, origin } = d, { dry, wet } = d.past, zero = from + d.lat, k0 = d.got, n = Math.min(end - zero - k0, 512);
    if (n <= 0) return;
    for (let i = 0; i < n; i++) {
      const k = k0 + i, w = Math.min(1, (k + 1) * RAMP, d.end === null ? 1 : Math.max(0, 1 - (from + k - d.end) * RAMP)), v = ring[mod(zero + k, ring.length)] * w;
      octX[i] = v;
      if (v) { const p = mod(from + k - origin, t.len); t.buf[p] += v; dry[p] += v; }
    }
    d.oct.run(octX, octY, n);
    for (let i = 0; i < n; i++) { const p = mod(from + k0 + i - OCT_DELAY - origin, t.len); t.octBuf[p] += octY[i]; wet[p] += octY[i]; }
    d.got += n;
    if (d.end !== null && d.got >= d.end - from + 2 * OCT_DELAY + 1 / RAMP) { d.oct.lent = false; this.dubs = this.dubs.filter((x) => x !== d); t.edits++; }
  }

  // Keep a track's pad or synth up to date: when the loop or the choice has changed, hand a copy of the loop to sounds.js
  // (through app.js). Copied a piece at a time, like everything long here. Until the new one is back, the last one plays,
  // or the loop as it is. During an overdub a new one is made every second or so: a layer has changed when it comes round.
  remake(t, now) {
    if (t.sound === 'natural' || t.rec || (t.state !== 'playing' && t.state !== 'stopped')) { t.job = null; return; }
    if (now >= t.again && this.dubs.some((d) => d.t === t)) { t.edits++; t.again = now + Math.max(sampleRate, 3 * t.took); }
    const src = t.oct ? t.octBuf : t.buf, key = t.sound + t.oct + t.edits;
    if (t.job && (t.job.sound !== t.sound || t.job.src !== src)) t.job = null; // (no longer wanted)
    if (!t.job && (!t.alt || t.alt.key !== key)) { t.job = { id: ++this.jobs, key, src, sound: t.sound, at: now, data: new Float32Array(t.len), k: 0 }; this.dirty = true; }
    const j = t.job;
    if (!j || !j.data) return;
    const to = Math.min(t.len, j.k + 20000);
    j.data.set(src.subarray(j.k, to), j.k); j.k = to;
    if (to === t.len) { this.port.postMessage({ type: 'make', i: this.tracks.indexOf(t), id: j.id, sound: j.sound, rate: sampleRate, data: j.data }, [j.data.buffer]); j.data = null; }
  }
  made({ i, id, l, r }) {
    const t = this.tracks[i], j = t.job;
    if (!j || j.id !== id) return;
    if (t.altNow > 0) { t.old = t.alt; t.swap = 1; }
    t.alt = { l, r, sound: j.sound, key: j.key }; t.job = null; t.took = currentFrame - j.at;
  }

  // The beat the effects go by: the metronome's, or a loop recorded without one is taken to have beats of 0.35 to 0.7 s.
  get pulse() {
    if (this.grid.on) return this.spb;
    let b = this.base || sampleRate / 2;
    while (b > 0.7 * sampleRate) b /= 2;
    return b;
  }

  // Whatever is due at frame f.
  events(f) {
    for (const t of this.tracks) {
      const r = t.rec;
      if (t.state === 'armed' && f >= r.start) {
        t.state = 'recording'; this.dirty = true;
        if (!this.tracks.some((x) => x.state === 'playing')) { this.origin = r.start; this.regrid(r.start); for (const x of this.tracks) x.origin = r.start; }
      }
      if (t.state === 'recording') {
        if (!r.len && f - r.start >= r.limit) { r.len = r.limit; this.dirty = true; }
        if (r.len && f >= r.start + r.len) {
          t.lift = lift(r.loud, r.peak); t.liftNow = this.auto ? t.lift : 1; t.peak = r.peak;
          t.state = 'playing'; t.len = r.len; t.origin = r.start; this.dirty = true;
          if (!this.base) { this.base = r.len; this.origin = this.gridOrigin = r.start; }
          this.past.push({ t, kind: 'loop' });
          if (t.want) this.layer(t, r.start + r.len);
        }
      }
      if (t.pend && f >= t.pend.at) {
        const p = t.pend;
        t.pend = null; this.dirty = true;
        t.state = p.kind === 'start' ? 'playing' : 'stopped';
        if (p.origin !== undefined) {
          this.regrid(p.origin); this.origin = p.origin;
          for (const x of this.tracks) if (x === t || x.state !== 'playing') x.origin = p.origin;
        }
        if (p.kind === 'start') this.drumming = true;
      }
      if (t.want && t.state === 'playing') this.layer(t, f);
      if (this.dubs.length && t.state !== 'playing') for (const d of this.dubs) if (d.t === t && d.end === null) { d.end = f; this.dirty = true; }
    }
  }

  // The drums at frame f, in drumL and drumR. The place in the loop comes from the beat, never from counting along, so
  // they cannot drift from the loops. After a jump or a cut, what was sounding fades from where it was (tailL, tailR).
  drumFrame(f, playing) {
    const d = this.drum;
    let at = null, l = 0, r = 0;
    if (d && this.drumming && !this.cal && (this.hear === 'always' || !playing)) {
      const b = this.beatsAt(f);
      if (b >= 0) {
        at = (b / d.beats % 1) * d.n;
        const i1 = Math.floor(at), x = at - i1, i0 = i1 ? i1 - 1 : d.n - 1, i2 = (i1 + 1) % d.n, i3 = (i1 + 2) % d.n, g = d.gain * this.drumVol;
        const mix = (s) => g * (s[i1] + 0.5 * x * (s[i2] - s[i0] + x * (2 * s[i0] - 5 * s[i1] + 4 * s[i2] - s[i3] + x * (3 * (s[i1] - s[i2]) + s[i3] - s[i0]))));
        l = mix(d.l); r = mix(d.r);
      }
    }
    if (this.drumAt !== null && (at === null || Math.abs(mod(at - this.drumAt + d.n / 2, d.n) - d.n / 2) > 8)) { this.tailL += this.drumL - l; this.tailR += this.drumR - r; }
    this.tailL *= 0.99; this.tailR *= 0.99;
    this.drumAt = at; this.drumL = l; this.drumR = r;
  }

  audible(f) { // the click
    if (!this.grid.on) return false;
    if (this.grid.sound === 'drums') return !this.tracks.some((t) => t.state === 'playing') && !!this.recording && (!this.drum || this.beatsAt(f) < 0); // counting the drummer in (or standing in, if there is none)
    if (this.click === 'silent') return false;
    return this.click === 'always' || (!!this.recording && !this.tracks.some((t) => t.state === 'playing'));
  }

  process(inputs, outputs) {
    const out = outputs[0], n = out[0].length, wet = outputs[1] && outputs[1][0], input = inputs[0] && inputs[0][0], f0 = currentFrame, { ring } = this;
    for (let i = 0; i < n; i++) {
      const v = input ? input[i] : 0, a = Math.abs(v);
      ring[(f0 + i) % ring.length] = v;
      if (a > this.peak) this.peak = a;
    }
    for (const t of this.tracks) if (t.rec) this.take(t, f0 + n);
    for (const d of this.dubs) this.add(d, f0 + n);
    for (const u of this.undone) this.remove(u, f0);
    for (const t of this.tracks) this.remake(t, f0);

    const c = this.cal, L = this.mixL, R = this.mixR;
    let beat = c ? null : this.grid.on ? this.nextBeat(f0) : null;
    for (let i = 0; i < n; i++) {
      const f = f0 + i;
      this.events(f);
      let dry = 0, playing = false;
      for (const t of this.tracks) {
        const on = t.state === 'playing' ? 1 : 0;
        if (on) playing = true;
        t.gain = on ? Math.min(1, t.gain + RAMP) : Math.max(0, t.gain - RAMP);
        t.octNow = t.oct ? Math.min(1, t.octNow + FLIP) : Math.max(0, t.octNow - FLIP);
        t.altNow = t.sound !== 'natural' && t.alt && (t.altNow > 0 || t.alt.sound === t.sound) ? Math.min(1, t.altNow + FLIP) : Math.max(0, t.altNow - FLIP);
        if (t.swap && (t.swap = Math.max(0, t.swap - FLIP)) === 0) t.old = null;
        let l = 0, r = 0;
        if (t.gain && t.len) {
          const p = mod(f - t.origin, t.len), a = t.alt, o = t.old, w = t.altNow;
          l = r = w < 1 ? (t.buf[p] * (1 - t.octNow) + t.octBuf[p] * t.octNow) * (1 - w) : 0;
          if (w > 0 && a) {
            l += (o ? a.l[p] + (o.l[p] - a.l[p]) * t.swap : a.l[p]) * w;
            r += (o ? a.r[p] + (o.r[p] - a.r[p]) * t.swap : a.r[p]) * w;
          }
        }
        t.liftNow += ((this.auto ? t.lift : 1) - t.liftNow) * 0.002;
        const g = t.gain * t.liftNow;
        t.l[i] = l * g; t.r[i] = r * g;
      }
      if (c) {
        const k = (f - c.start) / c.beat;
        if (k >= 0 && k < 12 && k % 1 === 0) this.voice = { s: this.ticks[k === 0 || k === 4 ? 1 : 0], i: 0 };
        if (k >= 0 && f - c.start < c.data.length) c.data[f - c.start] = ring[f % ring.length];
      } else if (beat && f >= beat.at) {
        if (f === beat.at && this.audible(f)) this.voice = { s: this.ticks[beat.one ? 1 : 0], i: 0 };
        beat = this.nextBeat(f + 1);
      }
      if (this.voice) {
        dry += this.voice.s[this.voice.i++] * this.clickVol;
        if (this.voice.i >= this.voice.s.length) this.voice = null;
      }
      this.drumFrame(f, playing);
      L[i] = dry + this.drumL + this.tailL; R[i] = dry + this.drumR + this.tailR;
      if (wet) wet[i] = 0;
    }
    const pulse = this.pulse, pos = (this.base ? mod(f0 - this.gridOrigin, this.base) : f0 - this.gridOrigin) / pulse;
    for (const t of this.tracks) {
      t.fx.run(t.l, t.r, n, pulse, pos);
      for (let i = 0; i < n; i++) {
        t.volNow += (t.vol - t.volNow) * 0.002;
        t.revNow = t.rev ? Math.min(1, t.revNow + FLIP) : Math.max(0, t.revNow - FLIP);
        const l = t.l[i] * t.volNow, r = t.r[i] * t.volNow;
        L[i] += l; R[i] += r;
        if (wet) wet[i] += (l + r) / 2 * t.revNow;
      }
    }
    const back = Math.exp(-1 / (0.15 * sampleRate)); // a limiter: what would go over TOP turns everything down, for a moment
    for (let i = 0; i < n; i++) {
      this.limit = Math.max(Math.abs(L[i]), Math.abs(R[i]), this.limit * back);
      const g = this.limit > TOP ? TOP / this.limit : 1;
      out[0][i] = L[i] * g; if (out[1]) out[1][i] = R[i] * g;
    }
    if (c && f0 >= c.start + c.data.length) { this.cal = null; this.port.postMessage({ type: 'calibrated', data: c.data, beat: c.beat }); }

    if (f0 >= this.meterAt) { this.port.postMessage({ type: 'level', peak: this.peak }); this.peak = 0; this.meterAt = f0 + 2048; }
    if (this.dirty) { this.dirty = false; this.port.postMessage(this.state()); }
    return true;
  }

  state() {
    const { base, origin, gridOrigin, mode, grid } = this, rec = this.recording, last = this.past[this.past.length - 1];
    return {
      type: 'state',
      undo: rec ? { i: this.tracks.indexOf(rec), kind: 'recording' } : last ? { i: this.tracks.indexOf(last.t), kind: last.kind } : null, // what undo would undo
      base, origin, gridOrigin, mode, grid, calibrating: !!this.cal, drumming: !!this.drum && this.drumming,
      tracks: this.tracks.map((t) => ({
        state: t.state, making: !!t.job, lift: t.lift, peak: t.peak, dub: !!this.dub(t) || t.want, len: t.len, origin: t.origin, pend: t.pend && { ...t.pend },
        rec: t.rec && { start: t.rec.start, len: t.rec.len },
      })),
    };
  }
}

registerProcessor('looper', Looper);
