// Finds where notes start in a recording. From rhythm-practice's js/analysis.js, unchanged; used by Calibrate.
(function () {
  'use strict';

  function makeFFT(n) {
    const levels = Math.round(Math.log2(n));
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); }
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < levels; b++) r |= ((i >>> b) & 1) << (levels - 1 - b);
      rev[i] = r;
    }
    return function fft(re, im) {
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
      }
      for (let size = 2; size <= n; size *= 2) {
        const half = size / 2, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = i, k = 0; j < i + half; j++, k += step) {
            const tr = re[j + half] * cos[k] + im[j + half] * sin[k];
            const ti = -re[j + half] * sin[k] + im[j + half] * cos[k];
            re[j + half] = re[j] - tr; im[j + half] = im[j] - ti;
            re[j] += tr; im[j] += ti;
          }
        }
      }
    };
  }

  // Returns onset times in seconds from the start of `x`.
  // sensitivity: 0 (only strong attacks) … 1 (everything).
  function detectOnsets(input, inputSr, sensitivity) {
    // Work at ~24 kHz with log-spaced bands (8 per octave): plenty for attacks, and fast.
    const dec = Math.max(1, Math.round(inputSr / 24000));
    const sr = inputSr / dec;
    const x = new Float32Array(Math.floor(input.length / dec));
    for (let i = 0; i < x.length; i++) {
      let s = 0;
      for (let k = 0; k < dec; k++) s += input[i * dec + k];
      x[i] = s / dec;
    }
    const N = 512, H = 128;
    const nFrames = Math.floor((x.length - N) / H) + 1;
    if (nFrames < 4) return [];
    const fft = makeFFT(N);
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
    const bandOf = new Uint8Array(N / 2);
    for (let k = 1; k < N / 2; k++) bandOf[k] = Math.floor(8 * Math.log2(k));
    const nBands = bandOf[N / 2 - 1] + 1;
    const band = new Float64Array(nBands);
    const re = new Float64Array(N), im = new Float64Array(N);
    const prev = new Float64Array(nBands);
    const flux = new Float64Array(nFrames);
    const rms = new Float64Array(nFrames);
    for (let f = 0; f < nFrames; f++) {
      const o = f * H;
      let e = 0;
      for (let i = 0; i < N; i++) { const v = x[o + i]; re[i] = v * win[i]; im[i] = 0; e += v * v; }
      rms[f] = Math.sqrt(e / N);
      fft(re, im);
      band.fill(0);
      for (let k = 1; k < N / 2; k++) band[bandOf[k]] += re[k] * re[k] + im[k] * im[k];
      let s = 0;
      for (let b = 0; b < nBands; b++) {
        const mag = Math.log1p(1000 * Math.sqrt(band[b]));
        const d = mag - prev[b];
        if (d > 0) s += d;
        prev[b] = mag;
      }
      flux[f] = s;
    }
    flux[0] = 0;

    let maxRms = 0;
    for (const v of rms) maxRms = Math.max(maxRms, v);
    if (maxRms < 0.003) return []; // silence
    const sorted = Array.from(flux).sort((a, b) => a - b);
    const ref = sorted[Math.floor(sorted.length * 0.99)] || 1;
    const fn = flux.map((v) => v / ref);

    const delta = 0.55 - 0.47 * sensitivity;
    const gate = maxRms * Math.pow(10, (-30 - 15 * sensitivity) / 20);
    const minGap = Math.round((0.06 * sr) / H);
    const out = [];
    let last = -Infinity;
    for (let f = 2; f < nFrames - 2; f++) {
      const v = fn[f];
      if (v < fn[f - 1] || v < fn[f + 1] || v < fn[f - 2] || v < fn[f + 2]) continue;
      const lo = Math.max(0, f - 10), hi = Math.min(nFrames, f + 11);
      const local = Array.from(fn.subarray(lo, hi)).sort((a, b) => a - b);
      if (v < local[local.length >> 1] + delta) continue;
      const after = Math.max(rms[f], rms[Math.min(nFrames - 1, f + 2)]);
      if (after < gate) continue;
      // A new note raises the level; spectral wobble inside a held or decaying
      // note doesn't (and would otherwise cut that note short). Plucking a
      // string that is still ringing first stops it with the finger: the level
      // dips, then comes back about as loud as before. Climbing back out of
      // such a dip by at least 6 dB counts as a new note too.
      let before = 0;
      for (let k = Math.max(0, f - 8); k <= Math.max(0, f - 3); k++) before = Math.max(before, rms[k]);
      let dip = Infinity;
      for (let k = Math.max(0, f - 12); k <= f - 1; k++) dip = Math.min(dip, rms[k]);
      let peak = 0;
      for (let k = f; k <= Math.min(nFrames - 1, f + 6); k++) peak = Math.max(peak, rms[k]);
      if (peak < before * 1.2 && !(dip < before * 0.6 && peak >= dip * 2)) continue;
      if (f - last < minGap) {
        // Two detections this close are one note: often the finger or bow
        // noise, then the string blooming. The note starts at the first one,
        // so keep that; it just takes on the stronger detection's strength.
        if (out.length) out[out.length - 1].strength = Math.max(out[out.length - 1].strength, v);
        continue;
      }
      out.push({ frame: f, strength: v });
      last = f;
    }
    return backtrack(x, sr, out.map((o) => (o.frame * H + N / 2) / sr));
  }

  // The flux peak is where a note's sound is surging most, which on a pluck
  // comes after the attack you hear, by an amount that changes with the string
  // and how hard you pluck. Move each onset back to where the level began to
  // rise: where it last crossed a tenth of the way from the quiet before the
  // note up to the note's peak. The level is the loudest sample in the last
  // 20 ms, read every 1 ms: holding the peak that long keeps the waveform of a
  // low string (a 15 ms cycle) from making the level wobble.
  function backtrack(x, sr, onsets) {
    const h = Math.max(1, Math.round(sr * 0.001)), hold = 20;
    const n = Math.floor(x.length / h);
    const blk = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      let m = 0;
      for (let i = k * h, end = i + h; i < end; i++) { const v = Math.abs(x[i]); if (v > m) m = v; }
      blk[k] = m;
    }
    const env = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      let m = 0;
      for (let j = Math.max(0, k - hold + 1); j <= k; j++) if (blk[j] > m) m = blk[j];
      env[k] = m;
    }
    const at = (k) => (k + 0.5) * h / sr;
    const idx = (t) => Math.floor((t * sr) / h);
    let floor = 0; // nothing before the previous note's start
    return onsets.map((t) => {
      const c = idx(t);
      const lo = Math.max(floor, c - 50, 0);   // look back at most ~50 ms
      const hi = Math.min(n - 1, c + 30);      // the peak is within ~30 ms after
      if (hi <= lo) return t;
      let pk = lo;
      for (let k = lo; k <= hi; k++) if (env[k] > env[pk]) pk = k;
      let q = lo;
      for (let k = lo; k <= pk; k++) if (env[k] < env[q]) q = k;
      // Over a louder note still ringing, the new one is only a small bump and
      // its start can't be told from the ringing's own ups and downs: keep the
      // detection as it is.
      if (env[pk] < 2 * env[q]) { floor = c; return t; }
      const thr = env[q] + 0.1 * (env[pk] - env[q]);
      // Walk back from the peak, so a note still ringing underneath can't
      // pull the start earlier.
      let k = pk;
      while (k > q && env[k - 1] >= thr) k--;
      floor = k + 20; // the next note can't start in this one's first ~20 ms
      // Never move later than the detection itself.
      return Math.min(t, at(k));
    });
  }

  window.detectOnsets = detectOnsets;
})();
