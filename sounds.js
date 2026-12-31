// Turns a whole loop into another instrument: a pad, or a synth. A worker of its own, off both the audio and the screen,
// because it takes a moment (a fraction of a second for a loop of a few bars). It gets the loop's samples and gives back
// two channels exactly as long. A loop has no beginning: everything here reads round the corner, so the result loops too.
// Both work on chords as well as on single notes.

/* ---------------- tools ---------------- */

function makeFFT(n) {
  const bits = Math.log2(n), cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), rev = new Uint32Array(n);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
  for (let i = 0; i < n; i++) rev[i] = (rev[i >> 1] >> 1) | ((i & 1) << (bits - 1));
  return (re, im) => {
    for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let half = 1; half < n; half *= 2) {
      const step = n / half / 2;
      for (let i = 0; i < n; i += 2 * half) for (let j = i, k = 0; j < i + half; j++, k += step) {
        const b = j + half, tr = re[b] * cos[k] + im[b] * sin[k], ti = im[b] * cos[k] - re[b] * sin[k];
        re[b] = re[j] - tr; im[b] = im[j] - ti; re[j] += tr; im[j] += ti;
      }
    }
  };
}

function random(seed) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// The same loop in m samples instead of x.length.
function resample(x, m) {
  const n = x.length, r = n / m, cut = Math.min(1, 1 / r) * 0.92, half = Math.ceil(9 / cut), STEPS = 256, table = new Float64Array((2 * half + 1) * STEPS + 1), y = new Float32Array(m);
  for (let i = 0; i < table.length; i++) { const t = i / STEPS - half, a = Math.PI * t * cut, w = Math.PI * t / (half + 1); table[i] = cut * (a ? Math.sin(a) / a : 1) * (0.5 + 0.5 * Math.cos(w)); }
  for (let i = 0; i < m; i++) {
    const at = i * r, c = Math.floor(at), o = Math.round((1 - (at - c)) * STEPS);
    let s = 0;
    for (let k = -half + 1, j = c - half + 1, q = o; k <= half; k++, j++, q += STEPS) s += x[j < 0 ? j + n : j >= n ? j - n : j] * table[q];
    y[i] = s;
  }
  return y;
}

const rms = (x) => { let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / x.length); };

// As loud as the loop was, but never past 0.9.
function level(out, x, gain) {
  const now = Math.hypot(rms(out[0]), rms(out[1])) / Math.SQRT2;
  let top = 0;
  for (const c of out) for (let i = 0; i < c.length; i++) top = Math.max(top, Math.abs(c[i]));
  const g = now > 1e-9 ? Math.min(gain * rms(x) / now, 0.9 / top) : 0;
  for (const c of out) for (let i = 0; i < c.length; i++) c[i] *= g;
  return out;
}

/* ---------------- pad ---------------- */

// What sounds in each third of a second, with the attacks taken out: every frequency keeps its level but starts at a random
// point of its wave (the idea of P. Nasca's PaulStretch, without the stretching). Notes ring on into the next, an octave
// above is mixed in, and the two sides get waves of their own, which makes it wide.
const RING = 0.35, SHINE = 0.45, LATE = 0.06, HOLD = 0.55; // seconds a note rings on; level of the octave above; seconds later, as it swells before its note; how evenly it holds, 0 to 1
function pad(x, rate) {
  const n = x.length, N = 16384, bins = Math.floor(6000 * N / rate), fft = makeFFT(N), win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / N));
  const frames = Math.max(4, Math.ceil(n / (N / 4))), hop = n / frames, keep = Math.exp(-hop / rate / RING), late = Math.round(LATE * rate);
  const re = new Float64Array(N), im = new Float64Array(N), mags = [], out = [new Float32Array(n), new Float32Array(n)];
  const place = (f) => Math.round(f * hop) - N / 2;
  const shape = Float64Array.from({ length: bins }, (_, k) => { const f = k * rate / N; return f < 30 ? 0 : Math.min(1, f / 90) / Math.sqrt(1 + (f / 1400) ** 2); });
  for (let f = 0; f < frames; f++) {
    for (let i = 0, p = ((place(f) % n) + n) % n; i < N; i++) { re[i] = x[p] * win[i]; im[i] = 0; if (++p === n) p = 0; }
    fft(re, im);
    mags.push(Float32Array.from({ length: bins }, (_, k) => Math.hypot(re[k], im[k])));
  }
  for (let f = 1; f < 2 * frames; f++) { const a = mags[(f - 1) % frames], b = mags[f % frames]; for (let k = 0; k < bins; k++) if (a[k] * keep > b[k]) b[k] = a[k] * keep; }
  // Evened out: a note that has died away to a tenth is held at about a third. What is next to silence stays that.
  const power = mags.map((m) => Math.sqrt(m.reduce((a, v) => a + v * v, 0))), most = Math.max(...power) + 1e-12, hold = power.map((p) => Math.min(1, p / most * 100) / (Math.pow(p / most, HOLD) + 1e-3));
  for (let f = 0; f < frames; f++) {
    const m = mags[f], next = random(f + 1); // (the same waves each time, so that a loop does not change its sound when a layer is added)
    re.fill(0); im.fill(0);
    for (let k = 1; k < bins; k++) {
      const a = (m[k] + (k & 1 ? SHINE / 2 * (m[k >> 1] + m[(k >> 1) + 1]) : SHINE * m[k >> 1])) * shape[k] * hold[f], p = 2 * Math.PI * next(), q = 2 * Math.PI * next();
      const lr = a * Math.cos(p), li = a * Math.sin(p), rr = a * Math.cos(q), ri = a * Math.sin(q); // left in the real part, right in the imaginary
      re[k] = lr - ri; im[k] = li + rr; re[N - k] = lr + ri; im[N - k] = rr - li;
    }
    fft(re, im);
    for (let i = 0, p = (((place(f) + late) % n) + n) % n; i < N; i++) { out[0][p] += re[i] * win[i]; out[1][p] += im[i] * win[i]; if (++p === n) p = 0; }
  }
  return level(out, x, 1);
}

/* ---------------- synth ---------------- */

// Each partial of each note becomes a sawtooth-like wave of its own: the sound is split into narrow bands (as for the
// octave up, see engine.js), and in each the wave's angle is multiplied by 1, 2, 3... for its harmonics. Then what a synth
// does: the notes hold instead of dying away, a resonant filter opens on each attack, and a slow detune spreads it out.
function synth(x, rate) {
  const m = Math.round(x.length / Math.floor(rate / 14000)), slow = rate * m / x.length, s = resample(x, m), y = new Float64Array(m);
  const width = (f) => 15 + 0.08 * f, HARM = 6; // (narrower than the octave's: there is time here, and thirds down low stay apart)
  for (let f = 36; f < 1300; f += 0.5 * width(f)) {
    const len = Math.min(Math.round(slow / width(f)), m >> 1), a = new Float64Array(2 * len), b = new Float64Array(2 * len), w0 = 2 * Math.PI * f / slow, cr = Math.cos(w0), ci = Math.sin(w0);
    const mr = Math.cos(w0 * (len - 1)), mi = Math.sin(w0 * (len - 1)), scale = 1 / (len * len) / (1 + (f / 700) ** 2), top = Math.min(HARM, Math.floor(5500 / f));
    let wr = 1, wi = 0, ar = 0, ai = 0, br = 0, bi = 0, k = 0;
    for (let i = -2 * len; i < m + len - 1; i++) {
      const v = s[i < 0 ? i + m : i >= m ? i - m : i], pr = v * wr, pi = -v * wi;
      ar += pr - a[k]; ai += pi - a[k + 1]; a[k] = pr; a[k + 1] = pi;
      br += ar - b[k]; bi += ai - b[k + 1]; b[k] = ar; b[k + 1] = ai;
      k += 2; if (k === 2 * len) k = 0;
      const at = i - (len - 1); // the middle of what is in the averages
      if (at >= 0) {
        const mag = Math.sqrt(br * br + bi * bi) + 1e-15, er = wr * mr + wi * mi, ei = wi * mr - wr * mi, ur = (br * er - bi * ei) / mag, ui = (br * ei + bi * er) / mag;
        let hr = ur, hi = ui, sum = hr;
        for (let h = 2; h <= top; h++) { const t = hr * ur - hi * ui; hi = hr * ui + hi * ur; hr = t; sum += hr / h; }
        y[at] += scale * mag * sum;
      }
      const t = wr * cr - wi * ci; wi = wr * ci + wi * cr; wr = t;
      if ((i & 1023) === 0) { const fix = 1 / Math.sqrt(wr * wr + wi * wi); wr *= fix; wi *= fix; }
    }
  }
  // How loud it is, and how much of an attack there is, all the way round (twice: the first time only to get going).
  const env = new Float64Array(m), hit = new Float64Array(m), down = Math.exp(-1 / (0.05 * slow)), up = 1 - Math.exp(-1 / (0.004 * slow)), sag = 1 - Math.exp(-1 / (0.12 * slow));
  let e = 0, sm = 0, lag = 0, peak = 1e-9;
  for (let i = 0; i < 2 * m; i++) { e = Math.max(Math.abs(s[i % m]), e * down); sm += (e - sm) * up; lag += (sm - lag) * sag; env[i % m] = sm; hit[i % m] = Math.max(0, sm - lag); if (i >= m) peak = Math.max(peak, sm); }
  // The filter: a state-variable low-pass (A. Simper's), 350 Hz up to about 3 kHz.
  const z = new Float32Array(m);
  let c1 = 0, c2 = 0, sweep = 0, a1 = 0, a2 = 0, a3 = 0;
  for (let i = 0; i < 2 * m; i++) {
    const p = i % m, rel = env[p] / peak;
    sweep = Math.max(hit[p] / (env[p] + 0.02 * peak), sweep * (1 - 1 / (0.22 * slow)));
    if ((i & 15) === 0) { const g = Math.tan(Math.PI * Math.min(4500, 350 + 700 * Math.sqrt(rel) + 3200 * sweep) / slow), k = 0.55; a1 = 1 / (1 + g * (g + k)); a2 = g * a1; a3 = g * a2; }
    const v0 = y[p] / (Math.pow(env[p] / peak, 0.6) + 0.02) * Math.min(1, rel * 60), v3 = v0 - c2, v1 = a1 * c1 + a2 * v3, v2 = c2 + a2 * c1 + a3 * v3;
    c1 = 2 * v1 - c1; c2 = 2 * v2 - c2;
    if (i >= m) z[p] = v2;
  }
  const full = resample(z, x.length), n = x.length, out = [new Float32Array(n), new Float32Array(n)], turns = Math.max(1, Math.round(0.5 * n / rate)), depth = 0.0022 * rate;
  for (let i = 0; i < n; i++) {
    const a = Math.sin(2 * Math.PI * turns * i / n) * depth;
    for (let c = 0; c < 2; c++) { const q = i - depth + (c ? a : -a), j = Math.floor(q), w = q - j; out[c][i] = 0.6 * full[i] + 0.6 * (full[(j + n) % n] * (1 - w) + full[(j + 1 + n) % n] * w); }
  }
  return level(out, x, 0.9);
}

if (typeof self !== 'undefined' && self.postMessage) self.onmessage = ({ data: { i, id, sound, rate, data } }) => {
  const t0 = performance.now(), [l, r] = (sound === 'pad' ? pad : synth)(data, rate);
  self.postMessage({ i, id, l, r, ms: performance.now() - t0 }, [l.buffer, r.buffer]);
};
