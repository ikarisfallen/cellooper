// Runs engine.js outside the browser, sample by sample, with a pretend player: what they play along to reaches the
// input OUT + IN later, as on a phone.
//   node tools/engine-test.mjs [part of a test's name]
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const SR = 48000, OUT = 1440, IN = 960, LAT = OUT + IN; // 30 ms out, 20 ms in
globalThis.sampleRate = SR; globalThis.currentFrame = 0;
let Looper;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { sent: [], postMessage: (m) => this.port.sent.push(m) }; } };
globalThis.registerProcessor = (n, c) => { Looper = c; };
const src = readFileSync(new URL('../engine.js', import.meta.url), 'utf8');
export const { OctaveUp, SEAM, OCT_DELAY } = new Function(src + '\nreturn { OctaveUp, SEAM, OCT_DELAY };')();

class Rig {
  constructor(set = {}) {
    globalThis.currentFrame = 0;
    this.l = new Looper(); this.out = []; this.notes = [];
    this.send({ do: 'set', latency: LAT / SR, ...set });
  }
  send(m) { this.l.port.onmessage({ data: m }); }
  get now() { return globalThis.currentFrame; }
  get t() { return this.l.tracks; }
  press(i) { this.send({ do: 'press', i, at: this.now - OUT }); } // (what they were hearing)
  // play(f): an impulse played along to what is heard from frame f
  play(f, v = 0.5) { this.notes.push([Math.round(f) + LAT, v]); }
  to(frame) {
    while (this.now < frame) {
      const x = new Float32Array(128), a = [new Float32Array(128)], b = [new Float32Array(128)];
      for (const [f, v] of this.notes) if (f >= this.now && f < this.now + 128) x[f - this.now] = v;
      this.l.process([[x]], [a, b]);
      this.out.push(a[0]);
      globalThis.currentFrame += 128;
    }
  }
  sec(s) { this.to(this.now + s * SR); }
  hits(from, to, min = 0.05) { const h = []; for (let f = from; f < to; f++) if (Math.abs(this.out[f >> 7]?.[f & 127] ?? 0) > min) h.push(f); return h; }
}
const tests = [], test = (n, f) => tests.push([n, f]);
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a}, expected ${b} (within ${tol})`);

test('free first loop: length is press to press, notes come back in time', () => {
  const r = new Rig(); r.to(SR);
  r.press(0); const s = r.l.tracks[0].rec.start;
  r.play(s + 4800); r.play(s + 48000, 0.4); r.to(SR + 96000);
  r.press(0); r.sec(5);
  const { len, origin } = r.t[0];
  near(len, 96000, 128, 'length'); assert.equal(r.t[0].state, 'playing'); assert.equal(r.l.base, len); assert.equal(origin, s);
  assert.deepEqual(r.hits(0, r.now).slice(0, 4), [s + len + 4800, s + len + 48000, s + 2 * len + 4800, s + 2 * len + 48000]);
});

const GRID = { grid: { on: true, bpm: 97, beats: 4 }, click: 'silent' }, BAR = 60 * SR / 97 * 4;
for (const [bars, want] of [[1.6, 2], [2.4, 2], [0.2, 1], [3.95, 4]]) test(`metronome: ${bars} bars played gives ${want}, looping without a gap`, () => {
  const r = new Rig(GRID); r.to(SR);
  r.press(0); const s = r.t[0].rec.start;
  near(s - r.now, BAR, 5000, 'count-in');
  for (let k = 0; k < want * 4; k++) r.play(s + 2000 + k * BAR / 4);
  r.to(s + bars * BAR + OUT); r.press(0); r.to(s + 3 * want * BAR);
  assert.equal(r.t[0].len, Math.round(want * BAR));
  const end = s + r.t[0].len, late = Math.max(end, s + bars * BAR + OUT + 256);
  for (const f of [0, 1, 2, 3].map((k) => Math.round(end + 2000 + k * BAR / 4))) if (f > late + 300) assert.ok(r.hits(f - 1, f + 2).length, 'note missing at ' + f);
});

function firstLoop(r, sec = 2) { r.to(SR); r.press(0); r.play(r.t[0].rec.start + 9600); r.to(SR + sec * SR); r.press(0); r.sec(0.3); return r.t[0].len; }

for (const [n, want] of [[0.8, 1], [1.45, 1], [1.6, 2], [3.1, 3]]) test(`second track: ${n} loops played gives ${want}`, () => {
  const r = new Rig(), len = firstLoop(r);
  r.press(1); const s = r.t[1].rec.start;
  assert.equal((s - r.l.origin) % len, 0); assert.ok(s > r.now);
  r.play(s + 20000, 0.3); r.to(s + n * len + OUT); r.press(1);
  const k = Math.ceil(n / want + 0.3); // a time round that is surely playing
  r.to(s + (k * want + 1) * len + 500);
  assert.equal(r.t[1].len, want * len); assert.equal(r.t[0].state, 'playing');
  assert.deepEqual(r.hits(s + k * want * len, s + k * want * len + len), [s + k * want * len + 9600, s + k * want * len + 20000]);
});

test('a press just after the loop point still records from it', () => {
  const r = new Rig(), len = firstLoop(r);
  const b = r.l.origin + 3 * len; r.play(b + 10, 0.3); r.to(b + OUT + 0.1 * SR); r.press(1);
  assert.equal(r.t[1].rec.start, b); r.to(b + len); r.press(1); r.to(b + 3 * len);
  assert.ok(r.hits(b + 2 * len + 5, b + 2 * len + 15).length);
});

test('alternate: one at a time, each finishes its loop, and a second tap changes your mind', () => {
  const r = new Rig({ mode: 'alternate' }), len = firstLoop(r);
  r.press(1); const s = r.t[1].rec.start; r.play(s + 15000, 0.3); r.to(s + 1000);
  assert.deepEqual(r.t.map((t) => t.state), ['stopped', 'recording']);
  r.to(s + len * 0.9); r.press(1); r.to(s + 1.5 * len);
  assert.deepEqual(r.t.map((t) => t.state), ['stopped', 'playing']);
  r.press(0); assert.equal(r.t[1].state, 'playing'); r.to(s + 2 * len - 200); assert.equal(r.t[1].state, 'playing');
  r.to(s + 2 * len + 200); assert.deepEqual(r.t.map((t) => t.state), ['playing', 'stopped']);
  r.to(s + 3 * len); assert.deepEqual(r.hits(s + 2 * len, s + 3 * len), [s + 2 * len + 9600]);
  r.sec(0.3); r.press(1); r.sec(0.1); r.press(1); r.sec(5);
  assert.deepEqual(r.t.map((t) => t.state), ['playing', 'stopped']);
});

test('blend: tracks go on and off and come back in step', () => {
  const r = new Rig(), len = firstLoop(r);
  r.press(1); const s = r.t[1].rec.start; r.play(s + 15000, 0.3); r.to(s + len); r.press(1); r.to(s + 2.5 * len);
  r.press(0); r.sec(0.1); assert.deepEqual(r.t.map((t) => t.state), ['stopped', 'playing']);
  r.press(0); r.sec(0.1); assert.deepEqual(r.t.map((t) => t.state), ['playing', 'playing']);
  r.to(s + 5 * len); assert.deepEqual(r.hits(s + 4 * len, s + 5 * len), [s + 4 * len + 9600, s + 4 * len + 15000]);
  r.send({ do: 'stopAll' }); r.sec(0.733); r.send({ do: 'playAll' }); const o = r.now; r.to(o + len);
  assert.deepEqual(r.hits(o, o + len), [o + 9600, o + 15000]);
  r.send({ do: 'set', mode: 'alternate' }); r.to(o + 2.5 * len); assert.equal(r.t.filter((t) => t.state === 'playing').length, 1);
});

test('blend with a metronome: off and on at bar lines', () => {
  const r = new Rig(GRID); r.to(SR); r.press(0); const s = r.t[0].rec.start; r.to(s + 4 * BAR); r.press(0); r.to(s + 5.5 * BAR);
  r.press(0); r.to(s + 5.95 * BAR); assert.equal(r.t[0].state, 'playing'); r.to(s + 6.05 * BAR); assert.equal(r.t[0].state, 'stopped');
});

test('click: on every beat for the first loop, then quiet; "always" goes on, in step with the loop', () => {
  const r = new Rig({ ...GRID, click: 'first' }); r.to(SR); r.press(0); const s = r.t[0].rec.start;
  const click = (f) => r.hits(Math.round(f) - 40, Math.round(f)).length === 0 && r.hits(Math.round(f), Math.round(f) + 300).length > 0;
  r.to(s + 2 * BAR); r.press(0); r.sec(1);
  for (let k = -4; k < 8; k++) assert.ok(click(s + k * BAR / 4), 'beat ' + k);
  assert.equal(r.hits(s + 2 * BAR + 5000, r.now).length, 0);
  r.send({ do: 'set', click: 'always' }); const far = s + 40 * r.t[0].len; r.to(far + BAR);
  for (let k = 0; k < 4; k++) assert.ok(click(far + k * BAR / 4), 'late beat ' + k);
});

test('clear frees the interval; cancelling an armed track changes nothing', () => {
  const r = new Rig(), len = firstLoop(r);
  r.press(1); r.press(1); assert.equal(r.t[1].state, 'empty'); assert.equal(r.l.base, len);
  r.send({ do: 'clear', i: 0 }); assert.equal(r.l.base, 0); r.sec(0.1); assert.equal(r.hits(r.now - 1000, r.now).length, 0);
});

test('seam: a held note loops without a click', () => {
  const r = new Rig(); const send = r.l.process.bind(r.l);
  r.l.process = (inp, out) => { for (let i = 0; i < 128; i++) inp[0][0][i] = 0.4 * Math.sin(2 * Math.PI * 55.3 * (currentFrame + i) / SR); return send(inp, out); };
  r.to(SR); r.press(0); r.to(SR * 2.37); r.press(0); r.sec(6);
  let max = 0, p = 0; for (let f = SR * 3; f < r.now; f++) { const v = r.out[f >> 7][f & 127]; if (f > SR * 3) max = Math.max(max, Math.abs(v - p)); p = v; }
  assert.ok(max < 0.4 * 2 * Math.PI * 55.3 / SR * 2, 'largest step ' + max);
});

/* ---- drums ---- */
// A drum loop of four bars that is only an impulse on each beat: 0.5 on its very first, 0.2 on the others.
const DRUMS = { grid: { on: true, bpm: 100, beats: 4, sound: 'drums' }, click: 'silent' }, BEAT = 0.6 * SR;
function drumRig(set = {}, beats = 16) {
  const r = new Rig({ ...DRUMS, ...set }), l = new Float32Array(Math.round(beats * BEAT * 0.999)); // (a little off its tempo, as the real ones are)
  for (let b = 0; b < beats; b++) { const p = Math.round(b * l.length / beats); l[p] = l[p + 1] = l[(p || l.length) - 1] = b ? 0.2 : 0.5; }
  r.send({ do: 'addDrum', bpm: 100, l, r: l, beats, gain: 1 }); return r;
}
const drumAt = (r, f) => { let m = 0; for (let i = Math.round(f) - 3; i <= f + 3; i++) m = Math.max(m, Math.abs(r.out[i >> 7]?.[i & 127] ?? 0)); return m > 0.35 ? 'ONE' : m > 0.12 ? 'beat' : '-'; };
const line = (r, from, n) => Array.from({ length: n }, (_, k) => drumAt(r, from + k * BEAT)).join(' ');
const FOUR = 'ONE' + ' beat'.repeat(15);

test('drums: counted in, on the beat from the first note, in their own four bars over a three-bar loop', () => {
  const r = drumRig(); r.to(SR); assert.equal(r.hits(0, r.now).length, 0);
  r.press(0); const s = r.t[0].rec.start; r.to(s + 12 * BEAT); r.press(0);
  for (let k = 1; k < 5; k++) assert.ok(r.hits(s - k * BEAT, s - k * BEAT + 300).length > 100, 'count-in click ' + k); // (a click is long, an impulse is not)
  const far = s + 48 * BEAT * 10; r.to(far + 16.5 * BEAT);
  assert.equal(r.t[0].len, 12 * BEAT); assert.equal(line(r, s, 16), FOUR); assert.equal(line(r, s + 16 * BEAT, 16), FOUR); assert.equal(line(r, far, 16), FOUR);
});
test('drums alone: Play starts them, recording comes in on their next bar and they play on, Stop stops them', () => {
  const r = drumRig(); r.to(SR); r.send({ do: 'playAll' }); const o = r.now;
  r.to(o + 9.3 * BEAT); r.press(0); assert.equal(r.t[0].rec.start, o + 12 * BEAT); r.to(o + 19.8 * BEAT); r.press(0); r.to(o + 33 * BEAT);
  assert.equal(line(r, o, 32), FOUR + ' ' + FOUR); assert.equal(r.t[0].len, 8 * BEAT);
  r.press(0); r.to(o + 41 * BEAT); assert.equal(r.t[0].state, 'stopped'); assert.equal(drumAt(r, o + 40 * BEAT), 'beat');
  r.press(0); r.to(o + 45 * BEAT); assert.equal(r.t[0].origin, o + 44 * BEAT); assert.equal(r.t[0].state, 'playing');
  r.send({ do: 'stopAll' }); r.to(o + 60 * BEAT); assert.equal(line(r, o + 46 * BEAT, 13), Array(13).fill('-').join(' '));
});
test('drums: a switch in Alternate does not disturb them; "first loop" leaves the loop alone', () => {
  const r = drumRig({ mode: 'alternate' }); r.to(SR); r.press(0); const s = r.t[0].rec.start; r.to(s + 4 * BEAT); r.press(0); r.to(s + 5 * BEAT);
  r.press(1); r.to(s + 12 * BEAT); r.press(1); r.to(s + 13 * BEAT); r.press(0); r.to(s + 33 * BEAT);
  assert.deepEqual(r.t.map((t) => t.state), ['playing', 'stopped']); assert.equal(line(r, s, 32), FOUR + ' ' + FOUR);
  const q = drumRig({ hear: 'first' }); q.to(SR); q.press(0); const p = q.t[0].rec.start; q.to(p + 4 * BEAT); q.press(0); q.to(p + 12 * BEAT);
  assert.equal(line(q, p, 4), 'ONE beat beat beat'); assert.equal(line(q, p + 5 * BEAT, 6), '- - - - - -');
});
test('drums and click can be swapped at the same tempo, not to another', () => {
  const r = drumRig({ grid: { ...DRUMS.grid, sound: 'click' } }); r.to(SR); r.press(0); const s = r.t[0].rec.start; r.to(s + 4 * BEAT); r.press(0); r.to(s + 5.5 * BEAT);
  r.send({ do: 'set', grid: { ...DRUMS.grid, bpm: 120 } }); assert.equal(r.l.grid.bpm, 100);
  r.send({ do: 'set', grid: DRUMS.grid }); r.to(s + 16 * BEAT); assert.equal(line(r, s + 6 * BEAT, 9), Array(9).fill('beat').join(' '));
});

/* ---- overdub ---- */
test('overdub: layers land where they were played, time after time, and the loop keeps its length', () => {
  const r = new Rig(), len = firstLoop(r), o = r.t[0].origin, at = (k, p) => o + k * len + p;
  r.to(at(2, 30000)); r.send({ do: 'overdub', i: 0, at: r.now - OUT }); assert.ok(r.l.state().tracks[0].dub);
  r.play(at(2, 50000), 0.3); r.play(at(3, 20000), 0.2); r.to(at(3, 40000)); r.press(0); assert.equal(r.t[0].state, 'playing'); assert.ok(!r.l.state().tracks[0].dub);
  r.play(at(3, 60000), 0.4); r.to(at(8, 0)); // (after the end: not in it)
  assert.equal(r.t[0].len, len);
  for (const k of [4, 5, 7]) assert.deepEqual(r.hits(at(k, 0), at(k + 1, 0)), [at(k, 9600), at(k, 20000), at(k, 50000)]);
  assert.equal(r.l.dubs.length, 0); assert.ok(r.l.octaves.every((x) => !x.lent));
});
test('overdub: the octave up has the layer too, on time', () => {
  const r = new Rig({ track: 0, oct: true }), len = firstLoop(r), o = r.t[0].origin;
  r.to(o + 2 * len + 30000); r.send({ do: 'overdub', i: 0, at: r.now - OUT }); r.play(o + 2 * len + 60000, 0.9); r.to(o + 3 * len); r.press(0); r.to(o + 5 * len);
  const e = (p) => { let s = 0; for (let f = p - 1500; f < p + 1500; f++) s += r.t[0].octBuf[f] ** 2; return s; };
  assert.ok(e(60000) > 30 * e(75000) + 1e-9, 'octave of the layer: ' + e(60000) + ' against ' + e(75000));
});
test('overdub: straight from recording, from stopped, and ended by a switch or a recording', () => {
  const r = new Rig(); r.to(SR); r.press(0); const s = r.t[0].rec.start; r.to(s + 96000); r.send({ do: 'overdub', i: 0, at: r.now - OUT }); r.sec(0.2);
  const len = r.t[0].len; near(len, 96000 - OUT, 128, 'length'); assert.ok(r.l.dub(r.t[0])); r.play(s + len + 40000, 0.3); r.to(s + 3 * len); assert.equal(r.hits(s + 2 * len, s + 3 * len)[0], s + 2 * len + 40000);
  r.send({ do: 'stopAll' }); r.sec(0.5); assert.equal(r.l.dubs.length, 0);
  r.send({ do: 'overdub', i: 0, at: r.now }); r.sec(0.3); assert.equal(r.t[0].state, 'playing'); assert.ok(r.l.dub(r.t[0]));
  r.press(1); const b = r.t[1].rec.start; assert.equal(r.l.dubs[0].end, b); r.to(b + 0.9 * len); assert.ok(!r.l.dub(r.t[0]));
  r.send({ do: 'overdub', i: 0, at: r.now }); assert.ok(!r.l.dub(r.t[0])); r.press(1); r.to(b + 2 * len);
  r.send({ do: 'overdub', i: 0, at: r.now }); r.send({ do: 'overdub', i: 1, at: r.now }); r.sec(0.2); assert.ok(!r.l.dub(r.t[0]) && r.l.dub(r.t[1]));
  r.send({ do: 'clear', i: 1 }); r.sec(0.2); assert.ok(r.l.octaves.every((x) => !x.lent)); assert.equal(r.t[1].state, 'empty');
});

/* ---- undo ---- */
test('undo: overdubs come off one by one, at once and completely, while the loop plays on; then the loop', () => {
  const r = new Rig(), len = firstLoop(r), t = r.t[0], o = t.origin, at = (k, p) => o + k * len + p, kind = () => r.l.state().undo?.kind;
  r.to(at(2, 0)); const dry = t.buf.slice(0, len), wet = t.octBuf.slice(0, len);
  const off = (a, b) => { let m = 0; for (let i = 0; i < len; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
  const layer = (k, p, v) => { r.to(at(k, 1000)); r.send({ do: 'overdub', i: 0, at: r.now - OUT }); r.play(at(k, p), v); r.to(at(k + 1, 0)); r.press(0); r.to(at(k + 1, 20000)); };
  layer(2, 50000, 0.3); const dry1 = t.buf.slice(0, len), wet1 = t.octBuf.slice(0, len); layer(4, 70000, 0.25); assert.ok(off(t.buf, dry1) > 0.2);
  r.to(at(6, 60000)); r.send({ do: 'undo' }); r.to(at(8, 0));
  assert.deepEqual(r.hits(at(6, 60000), at(8, 0)), [at(7, 9600), at(7, 50000)]); // (gone from the very next beat)
  assert.ok(off(t.buf, dry1) < 1e-5 && off(t.octBuf, wet1) < 1e-5); assert.equal(kind(), 'dub'); assert.equal(t.state, 'playing');
  r.send({ do: 'undo' }); r.to(at(9, 0)); assert.ok(off(t.buf, dry) < 1e-5 && off(t.octBuf, wet) < 1e-5); assert.equal(t.origin, o); assert.equal(kind(), 'loop');
  layer(9, 30000, 0.3); r.to(at(12, 0)); assert.deepEqual(r.hits(at(11, 0), at(12, 0)), [at(11, 9600), at(11, 30000)]); // done over
  r.send({ do: 'undo' }); r.sec(0.1); r.send({ do: 'undo' }); r.sec(0.1); assert.equal(t.state, 'empty'); assert.equal(r.l.base, 0); assert.equal(kind(), undefined); r.send({ do: 'undo' });
});
test('undo: in the middle of an overdub, of a recording, and only what is still there', () => {
  const r = new Rig(), len = firstLoop(r), t = r.t[0], o = t.origin, kind = () => r.l.state().undo; r.to(o + 2 * len); const dry = t.buf.slice(0, len);
  r.send({ do: 'overdub', i: 0, at: r.now - OUT }); r.play(r.now + 3000, 0.3); r.sec(0.4); r.send({ do: 'undo' }); r.play(r.now + 5000, 0.3); r.to(o + 5 * len);
  assert.ok(t.buf.subarray(0, len).every((v, i) => Math.abs(v - dry[i]) < 1e-5)); assert.equal(r.l.dubs.length, 0); assert.ok(r.l.octaves.every((x) => !x.lent));
  r.press(1); r.sec(0.1); assert.deepEqual(kind(), { i: 1, kind: 'recording' }); r.send({ do: 'undo' }); assert.deepEqual(r.t.map((x) => x.state), ['playing', 'empty']); assert.equal(r.l.base, len);
  r.press(1); const s = r.t[1].rec.start; r.to(s + len); r.press(1); r.to(s + 1.5 * len); r.send({ do: 'overdub', i: 0, at: r.now }); r.sec(0.3); r.press(0); r.sec(0.3);
  assert.deepEqual(kind(), { i: 0, kind: 'dub' }); r.send({ do: 'clear', i: 0 }); assert.deepEqual(kind(), { i: 1, kind: 'loop' });
});
test('undo: a layer under a sounding note goes without a click', () => {
  const r = new Rig(); firstLoop(r); const send = r.l.process.bind(r.l); let on = true;
  r.l.process = (inp, out) => { if (on) for (let i = 0; i < 128; i++) inp[0][0][i] = 0.4 * Math.sin(2 * Math.PI * 55 * (currentFrame + i) / SR); return send(inp, out); };
  const o = r.t[0].origin, len = r.t[0].len; r.to(o + 2 * len); r.send({ do: 'overdub', i: 0, at: r.now - OUT }); r.to(o + 3 * len); r.press(0); on = false; r.to(o + 4 * len + 40000);
  r.send({ do: 'undo' }); const f0 = r.now; r.sec(1); let p = r.out[(f0 >> 7) - 1][127], max = 0, late = 0;
  for (let f = f0; f < r.now; f++) { const v = r.out[f >> 7][f & 127]; if (f < o + 5 * len) { max = Math.max(max, Math.abs(v - p)); if (f > f0 + 300) late = Math.max(late, Math.abs(v)); } p = v; }
  assert.ok(max < 0.01, 'step ' + max); assert.ok(late < 1e-5, 'left ' + late);
});

/* ---- octave up ---- */
const octave = (x) => { const o = new OctaveUp(), y = new Float32Array(x.length); for (let i = 0; i < x.length; i += 512) { const n = Math.min(512, x.length - i), b = new Float32Array(n); o.run(x.subarray(i, i + n), b, n); y.set(b, i); } return y; };
const amp = (y, f, a = SR, b = 2 * SR) => { let c = 0, s = 0; for (let i = a; i < b; i++) { c += y[i] * Math.cos(2 * Math.PI * f * i / SR); s += y[i] * Math.sin(2 * Math.PI * f * i / SR); } return 2 * Math.hypot(c, s) / (b - a); };
test('octave: each note alone comes out at twice the pitch, at its own level', () => {
  const rows = [];
  for (const f of [42, 44, 65, 98, 147, 220, 330, 440, 880, 1760]) {
    const y = octave(Float32Array.from({ length: 2 * SR }, (_, i) => 0.3 * Math.sin(2 * Math.PI * f * i / SR)));
    rows.push([f, (amp(y, 2 * f) / 0.3).toFixed(2), (amp(y, f) / 0.3).toFixed(3)]);
  }
  console.log('   Hz, level an octave up, level left at the old pitch:', rows.map((r) => r.join(' ')).join(' | '));
  for (const [f, up, old] of rows) { near(+up, 1, 0.35, f + ' Hz'); assert.ok(+old < 0.03); }
});
test('octave: a chord stays a chord', () => {
  const fs = [98, 147, 233.1, 349.2], x = Float32Array.from({ length: 2 * SR }, (_, i) => fs.reduce((s, f) => s + 0.15 * Math.sin(2 * Math.PI * f * i / SR), 0)), y = octave(x);
  let tot = 0; for (let i = SR; i < 2 * SR; i++) tot += y[i] ** 2; tot /= SR;
  const got = fs.map((f) => amp(y, 2 * f) / 0.15), good = fs.reduce((s, f) => s + amp(y, 2 * f) ** 2 / 2, 0);
  console.log('   levels', got.map((v) => v.toFixed(2)).join(' '), ' energy in the right notes', (100 * good / tot).toFixed(1) + '%');
  for (const g of got) near(g, 1, 0.4, 'chord note'); assert.ok(good / tot > 0.9);
});
test('octave: attacks line up with the dry sound', () => {
  const rows = [];
  for (const f of [43.7, 65.4, 98, 146.8, 220]) {
    const x = new Float32Array(SR); for (let i = 12000; i < SR; i++) { const t = (i - 12000) / SR; for (let h = 1; h < 9; h++) x[i] += 0.3 / h * Math.exp(-t * (2 + h)) * Math.sin(2 * Math.PI * f * h * t + h); }
    const y = octave(x), env = (z) => { let m = 0; const e = z.map((v) => (m = Math.max(Math.abs(v), m * 0.9995))); const top = Math.max(...e.subarray(11000, 20000)); return (e.findIndex((v, i) => i > 11000 && v > top / 2) - 12000) / SR * 1000; };
    rows.push([f, env(x).toFixed(1), env(y).toFixed(1)]);
  }
  console.log('   Hz, ms to half level dry, octave:', rows.map((r) => r.join(' ')).join(' | '), ' written earlier by', (OCT_DELAY / SR * 1000).toFixed(1));
});
test('speed: the octave keeps far ahead of real time', () => {
  const x = Float32Array.from({ length: 4 * SR }, () => Math.random() - 0.5); octave(x); const t = performance.now(); octave(x); const share = (performance.now() - t) / 4000;
  console.log('   ' + (100 * share).toFixed(1) + '% of one core on this computer'); assert.ok(share < 0.2);
});

let bad = 0;
const run = tests.filter(([n]) => n.includes(process.argv[2] || ''));
for (const [n, f] of run) { try { f(); console.log('ok   ' + n); } catch (e) { bad++; console.log('FAIL ' + n + '\n     ' + e.message.split('\n').slice(0, 12).join('\n     ')); } }
console.log(bad ? `${bad} of ${run.length} failed` : `all ${run.length} passed`); process.exitCode = bad ? 1 : 0;
