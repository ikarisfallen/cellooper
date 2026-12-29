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
- **Overdub**, **Octave up**, **Reverb** and **Clear** sit left of each circle. The effects can be switched while a loop plays.
- **Settings > Calibrate** measures the phone's delay. Do it once per input and output.
- Keys: 1 / 2 (or a page-turning pedal's back / forward) are the tracks, space is Play/Stop, U is Undo.

Loops live in memory: closing the app loses them. Longest loop: 2 minutes.

## Run and test

    python -m http.server 4186          # http://localhost:4186/   add ?sim for a pretend bass
    node tools/engine-test.mjs [name]   # the engine, sample by sample

The microphone needs localhost or https.

## Files

- `engine.js` - the looper, on the audio thread: recording, loops, overdubs, click, drums, octave. Read its header first.
- `app.js` - the screen, the input, the delay.
- `listen.js` (finds the notes for Calibrate), `usb.js` (finds and opens the input), `samples.js` and `drums/` (the drum
  loops) - shared with the other bass apps: change them in `../cellobass-tools-utils`, then `node sync.js` there.
- `sw.js` - offline copy. Raise `CACHE` when a file is added or removed.

Deploy: GitHub Pages from the root of `main`; pushing deploys. Everything committed is public.
