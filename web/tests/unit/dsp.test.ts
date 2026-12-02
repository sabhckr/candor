import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DirectionEstimator,
  fft,
  FRAME,
  gccPhat,
  matchProfile,
  peakLag,
  PROFILES,
  SPEED_OF_SOUND,
  spectrum,
  type ArrayProfile,
} from "../../src/lib/live/dsp.ts";

const RATE = 48_000;

/** Deterministic white noise. */
function noise(n: number, seed = 1) {
  let s = seed;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out[i] = (s / 2 ** 32) * 2 - 1;
  }
  return out;
}

/** Delay a signal by a fractional number of samples (frequency-domain phase shift) and
 * return the middle FRAME samples, so edges don't wrap into the analysed frame. */
function delayed(src: Float64Array, delay: number, gain = 0.3): Float32Array {
  const n = src.length;
  const re = Float64Array.from(src), im = new Float64Array(n);
  fft(re, im);
  for (let k = 0; k < n; k++) {
    const f = k <= n / 2 ? k : k - n;
    const ang = (-2 * Math.PI * f * delay) / n;
    const c = Math.cos(ang), s = Math.sin(ang);
    const r = re[k] * c - im[k] * s;
    im[k] = re[k] * s + im[k] * c;
    re[k] = r;
  }
  fft(re, im, true);
  const start = (n - FRAME) / 2;
  return Float32Array.from(re.subarray(start, start + FRAME), (v) => v * gain);
}

/** Frames for a plane wave arriving from `bearingDeg` at the given microphone positions. */
function planeWave(positions: [number, number][], bearingDeg: number, seed: number, channelsTotal: number, map: number[]) {
  const src = noise(FRAME * 2, seed);
  const u = [Math.sin((bearingDeg * Math.PI) / 180), Math.cos((bearingDeg * Math.PI) / 180)];
  const frame: Float32Array[] = Array.from({ length: channelsTotal }, () => new Float32Array(FRAME));
  positions.forEach(([x, y], i) => {
    // Microphones further along u hear the wave earlier (smaller delay).
    const delaySamples = (-(x * u[0] + y * u[1]) / SPEED_OF_SOUND) * RATE;
    frame[map[i]] = delayed(src, delaySamples + 10);
  });
  return frame;
}

test("FFT round trip restores the signal", () => {
  const x = noise(256);
  const re = Float64Array.from(x), im = new Float64Array(256);
  fft(re, im);
  fft(re, im, true);
  for (let i = 0; i < 256; i++) assert.ok(Math.abs(re[i] - x[i]) < 1e-9);
});

test("GCC-PHAT recovers an integer and a fractional delay", () => {
  const src = noise(FRAME * 2, 7);
  for (const d of [5, -3, 2.5]) {
    const a = spectrum(delayed(src, d)), b = spectrum(delayed(src, 0));
    const p = peakLag(gccPhat(a, b, RATE), 20);
    assert.ok(Math.abs(p.lag - d) < 0.35, `expected ${d}, got ${p.lag}`);
    assert.ok(p.sharpness > 2.5, `sharpness ${p.sharpness}`);
  }
});

for (const profile of PROFILES) {
  test(`SRP-PHAT finds the bearing on the ${profile.name} geometry`, () => {
    const total = Math.max(...profile.channels) + 1;
    for (const truth of [0, 60, -110]) {
      const est = new DirectionEstimator(RATE, total, profile);
      for (let i = 0; i < 20; i++) est.push(planeWave(profile.positions, truth, 100 + i, total, profile.channels));
      const s = est.summary();
      assert.equal(s.state, "ok");
      assert.equal(s.method, "srp-phat");
      assert.ok(s.bearing !== null && Math.abs(s.bearing - truth) <= 10, `truth ${truth}, got ${s.bearing}`);
      assert.ok(s.confidence > 0.3);
      assert.equal(s.bins.length, 36);
      assert.equal(s.side, truth === 0 ? "center" : truth > 0 ? "left" : "right");
    }
  });
}

test("an unknown stereo pair gives only a side, and says why", () => {
  // Channel 1 (index 0) placed on the candidate's left, 10 cm apart.
  const pair: [number, number][] = [[0.05, 0], [-0.05, 0]];
  const est = new DirectionEstimator(RATE, 2, null);
  for (let i = 0; i < 20; i++) est.push(planeWave(pair, 70, 300 + i, 2, [0, 1]));
  const s = est.summary();
  assert.equal(s.state, "lateral");
  assert.equal(s.bearing, null);
  assert.equal(s.side, "left");
  assert.ok(s.tdoa_us !== null && s.tdoa_us < -100);
  assert.match(s.reason ?? "", /unknown/);
});

test("one channel cannot give a direction", () => {
  const est = new DirectionEstimator(RATE, 1, null);
  const s = est.summary();
  assert.equal(s.state, "unavailable");
  assert.match(s.reason ?? "", /1 channel/);
});

test("identical channels (a duplicated mono microphone) are reported, not located", () => {
  const est = new DirectionEstimator(RATE, 2, null);
  const src = noise(FRAME * 2, 9);
  for (let i = 0; i < 10; i++) {
    const ch = delayed(src, 0);
    est.push([ch, Float32Array.from(ch)]);
  }
  const s = est.summary();
  assert.equal(s.state, "unavailable");
  assert.match(s.reason ?? "", /same signal/);
});

test("silence is not located", () => {
  const profile = PROFILES[0];
  const est = new DirectionEstimator(RATE, 6, profile);
  for (let i = 0; i < 10; i++) est.push(Array.from({ length: 6 }, () => new Float32Array(FRAME)));
  const s = est.summary();
  assert.equal(s.active, 0);
  assert.equal(s.bearing, null);
});

test("profiles match by device label and channel count only", () => {
  assert.equal(matchProfile("ReSpeaker 4 Mic Array (UAC1.0)", 6)?.name, "ReSpeaker USB 4-mic array");
  assert.equal(matchProfile("ReSpeaker 4 Mic Array (UAC1.0)", 1), null);
  assert.equal(matchProfile("MacBook Pro Microphone", 1), null);
  const p: ArrayProfile = PROFILES[1];
  assert.equal(p.verified, false); // honest until checked on hardware
});
