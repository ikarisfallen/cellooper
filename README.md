# Cellooper

https://ikarisfallen.github.io/cellooper/

A two-track looper for a bass through a Fender Mustang (USB) into a phone. A static, installable web app, no build step.

- **Record** on either circle. The first loop sets the interval; the second track is always 1, 2, 3... times as long,
  rounded to the nearest when you press stop. It starts recording at the loop point.
- **Overdub** adds layers to a playing loop for as many times round as you like. Tap it, or the circle, to finish.
  The loop keeps its length. Pressed while recording, it ends the loop and goes straight on to layers.
- **Undo** takes back the last thing recorded, and says what that is: a recording or overdub still going on, then each
  overdub (all its rounds together), then the loops (a second tap to confirm). The loop plays on.
- **Metronome** or **Drums** (optional): a bar of count-in, then recording, stopping and starting land on bar lines, and
  the lights flash the beat. The metronome does any tempo; the drums are recorded loops in 4/4 at 60, 80, 100, 120, 140
  and 160 (the 180 loop, played slower). With drums, Play starts the drummer alone, and a recording comes in on the next
  bar. "Hear it" says when: only while recording with no loop playing ("First loop"), or always. The tempo is locked
  while there are loops, but metronome and drums can be swapped at the same tempo.
- **Blend** plays both, each switched on and off. **Alternate** plays one at a time: starting the other waits until this
  one gets to its end.
- **Overdub**, **Octave up**, **Reverb**, **Sound** and **Clear** sit left of each circle. The effects can be switched while a loop plays.
- **Sound** turns a track into a **Pad** or a **Synth** (chords too), and has six effects, each with a knob: filter,
  auto-wah, drive, chorus, tremolo (twice a beat) and echo (three quarters of a beat). They all combine, also with
  Octave up and Reverb. The pad or synth takes a moment to make; until it is ready the loop plays as it was. The
  recording itself never changes, so Natural always brings it back.
- **Turn up quiet loops** (Settings, on at first): each loop is brought to a good level when it is recorded, up to 32 dB;
  its overdubs get the same, so layers keep their balance. The Mustang's Master Volume wheel sets what it sends over USB.
  A limiter keeps everything together from distorting.
- **Settings > Calibrate** measures the phone's delay. Do it once per input and output.
- Keys: 1 / 2 (or a page-turning pedal's back / forward) are the tracks, space is Play/Stop, U is Undo.

Loops live in memory: closing the app loses them. Longest loop: 2 minutes.

## Run and test

    python -m http.server 4186          # http://localhost:4186/   add ?sim for a pretend bass
    node tools/engine-test.mjs [name]   # the engine, sample by sample
    node tools/sounds-test.mjs [pad]    # the pad and the synth

The microphone needs localhost or https.

## Files

- `engine.js` - the looper, on the audio thread: recording, loops, overdubs, click, drums, octave, live effects. Read its header first.
- `sounds.js` - turns a whole loop into a pad or a synth, in a worker.
- `app.js` - the screen, the input, the delay.
- `listen.js` (finds the notes for Calibrate), `usb.js` (finds and opens the input), `samples.js` and `drums/` (the drum
  loops) - shared with the other bass apps: change them in `../cellobass-tools-utils`, then `node sync.js` there.
- `sw.js` - offline copy. Raise `CACHE` when a file is added or removed.

Deploy: GitHub Pages from the root of `main`; pushing deploys. Everything committed is public.
