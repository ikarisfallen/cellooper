// Checks sounds.js on made-up plucked notes and chords.   node tools/sounds-test.mjs [pad|synth]
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const SR = 48000, make = new Function(readFileSync(new URL('../sounds.js', import.meta.url), 'utf8') + '\nreturn { pad, synth, rms };')();
const notes = (len, list) => { const x = new Float32Array(len); for (const [at, f, v = 0.25] of list) for (let i = 0; i < 1.6 * SR; i++) { const t = i / SR; let s = 0; for (let h = 1; h < 9; h++) s += Math.sin(2 * Math.PI * f * h * t + h) / h * Math.exp(-t * (2 + h)); x[(at + i) % len] += v * s * Math.min(1, i / 60); } return x; };
const band = (x, f, a, b) => { let best = 0; for (let g = f - 3; g <= f + 3; g += 1) { let c = 0, s = 0; for (let i = a; i < b; i++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i - a) / (b - a)); c += w * x[i] * Math.cos(2 * Math.PI * g * i / SR); s += w * x[i] * Math.sin(2 * Math.PI * g * i / SR); } best = Math.max(best, 4 * Math.hypot(c, s) / (b - a)); } return best; };
const power = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] ** 2; return s / (b - a); };
const only = process.argv[2]; let bad = 0;
const test = (n, f) => { try { f(); console.log('ok   ' + n); } catch (e) { bad++; console.log('FAIL ' + n + ': ' + e.message.split('\n')[0]); } };
for (const kind of ['pad', 'synth']) {
  if (only && only !== kind) continue;
  const len = 4 * SR + 137, x = notes(len, [[0, 98], [0, 123.5], [0, 146.8], [2 * SR, 87.3], [2 * SR, 110], [2 * SR, 130.8]]), out = make[kind](x, SR), [l, r] = out;
  test(kind + ': as long and about as loud as the loop, two sides, nothing broken', () => {
    assert.equal(l.length, len); const v = Math.hypot(make.rms(l), make.rms(r)) / Math.SQRT2 / make.rms(x); console.log('   level ' + v.toFixed(2)); assert.ok(v > 0.4 && v < 1.3);
    let same = 0, top = 0; for (let i = 0; i < len; i++) { same += l[i] * r[i]; top = Math.max(top, Math.abs(l[i])); assert.ok(Number.isFinite(l[i])); } same /= len * make.rms(l) * make.rms(r); console.log('   sides alike ' + same.toFixed(2) + ', peak ' + top.toFixed(2)); assert.ok(same < 0.95 && top <= 0.901);
  });
  test(kind + ': the chords are still the chords', () => {
    for (const [a, b, yes, no] of [[0.4, 1.7, [98, 123.5, 146.8], [87.3, 110, 130.8, 92.5]], [2.4, 3.7, [87.3, 110, 130.8], [98, 123.5, 146.8, 103.8]]]) {
      const y = yes.map((f) => band(l, 2 * f, a * SR | 0, b * SR | 0)), n = no.map((f) => band(l, 2 * f, a * SR | 0, b * SR | 0)); console.log('   in ' + y.map((v) => v.toFixed(3)).join(' ') + ', out ' + n.map((v) => v.toFixed(3)).join(' '));
      assert.ok(Math.min(...y) > 2 * Math.max(...n));
    }
  });
  test(kind + ': loops without a click', () => { let mid = 0; for (let i = 1; i < len; i++) mid = Math.max(mid, Math.abs(l[i] - l[i - 1])); const s = Math.abs(l[0] - l[len - 1]); console.log('   step at the seam ' + s.toFixed(4) + ', largest inside ' + mid.toFixed(4)); assert.ok(s <= mid); });
  test(kind + ': notes hold', () => { const one = notes(2 * SR, [[0, 98]]), y = make[kind](one, SR)[0], keep = (z) => 10 * Math.log10(power(z, 0.9 * SR | 0, 1.1 * SR | 0) / power(z, 0.15 * SR | 0, 0.35 * SR | 0)); console.log(`   level after a second: ${keep(one).toFixed(1)} dB, now ${keep(y).toFixed(1)} dB`); assert.ok(keep(y) > keep(one) + 3); });
  test(kind + ': notes start when they were played', () => { const one = notes(3 * SR, [[SR, 98]]), y = make[kind](one, SR)[0], win = SR / 100, e = Array.from({ length: 300 }, (_, k) => Math.sqrt(power(y, k * win, (k + 1) * win))), top = Math.max(...e.slice(90, 150)), at = e.findIndex((v, k) => k > 60 && v > top / 2) - 100; console.log(`   half level ${at * 10} ms after the attack`); assert.ok(Math.abs(at) <= 12); });
  test(kind + ': silence stays silent, and a short loop works', () => { assert.ok(make.rms(make[kind](new Float32Array(SR), SR)[0]) < 1e-9); const y = make[kind](notes(SR / 2, [[0, 98]]), SR)[0]; assert.ok(make.rms(y) > 0.01); });
  const big = notes(20 * SR, Array.from({ length: 40 }, (_, k) => [k * SR / 2, 60 + 7 * k % 90])), t = performance.now(); make[kind](big, SR); console.log('   ' + kind + ': a 20 second loop takes ' + Math.round(performance.now() - t) + ' ms here');
}
process.exitCode = bad ? 1 : 0;
