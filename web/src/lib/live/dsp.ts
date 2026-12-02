/** Sound-source direction from a multichannel microphone.
 *
 * * GCC-PHAT (generalised cross-correlation with phase transform) estimates the time
 *   difference of arrival (TDOA) between two microphones.
 * * SRP-PHAT (steered response power) beamforming scans candidate directions and sums the
 *   pairwise GCC-PHAT at the delays each direction implies; the peak is the bearing.
 *
 * Both need to know where the microphones are. Browsers expose channels, not geometry, so
 * an angle is only given for arrays with a known profile; for an unknown stereo pair only
 * the side is estimated, and a single channel gives nothing. Room reflections can make any
 * of these point the wrong way, so every result carries a confidence and spread.
 *
 * Direction convention (as seen by a candidate sitting in front of the microphone):
 * 0° = straight toward the candidate, + toward the candidate's left.
 *
 * Pure and dependency-free so it can be unit-tested with synthetic signals. */

import { decayInto } from "./filters.ts";

export const SPEED_OF_SOUND = 343; // m/s at about 20 °C
export const FRAME = 2048;
const BAND_LO = 200; // Hz: below this, room modes and hum dominate
const BAND_HI = 5000;

// ------------------------------------------------------------------ FFT

/** In-place iterative radix-2 complex FFT. `inverse` scales by 1/n. */
export function fft(re: Float64Array, im: Float64Array, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

export interface Spectrum {
  re: Float64Array;
  im: Float64Array;
}

const windows = new Map<number, Float64Array>();
function hann(n: number) {
  let w = windows.get(n);
  if (!w) {
    w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    windows.set(n, w);
  }
  return w;
}

/** Windowed, zero-padded (×2, so circular correlation doesn't wrap) spectrum. */
export function spectrum(x: Float32Array | Float64Array): Spectrum {
  const n = x.length * 2;
  const w = hann(x.length);
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < x.length; i++) re[i] = x[i] * w[i];
  fft(re, im);
  return { re, im };
}

/** GCC-PHAT cross-correlation of two spectra, as a function of lag in samples
 * (index 0..n-1, negative lags wrapped to the end). Restricted to the speech band. */
export function gccPhat(a: Spectrum, b: Spectrum, sampleRate: number): Float64Array {
  const n = a.re.length;
  const re = new Float64Array(n), im = new Float64Array(n);
  const lo = Math.floor((BAND_LO / sampleRate) * n), hi = Math.ceil((BAND_HI / sampleRate) * n);
  for (let k = 0; k < n; k++) {
    const f = k <= n / 2 ? k : n - k;
    if (f < lo || f > hi) continue;
    // A · conj(B)
    const r = a.re[k] * b.re[k] + a.im[k] * b.im[k];
    const i = a.im[k] * b.re[k] - a.re[k] * b.im[k];
    const mag = Math.hypot(r, i);
    if (mag > 1e-12) {
      re[k] = r / mag;
      im[k] = i / mag;
    }
  }
  fft(re, im, true);
  return re;
}

/** Correlation value at a fractional lag (samples; + means `a` arrives after `b`). */
export function at(r: Float64Array, lag: number): number {
  const n = r.length;
  const i = Math.floor(lag);
  const frac = lag - i;
  const v = (k: number) => r[((k % n) + n) % n];
  return v(i) * (1 - frac) + v(i + 1) * frac;
}

/** Peak lag within ±maxLag samples, refined by parabolic interpolation. */
export function peakLag(r: Float64Array, maxLag: number): { lag: number; value: number; sharpness: number } {
  let best = -Infinity, bestK = 0, sum = 0, count = 0;
  for (let k = -maxLag; k <= maxLag; k++) {
    const v = at(r, k);
    sum += Math.abs(v);
    count += 1;
    if (v > best) {
      best = v;
      bestK = k;
    }
  }
  const y0 = at(r, bestK - 1), y1 = best, y2 = at(r, bestK + 1);
  const denom = y0 - 2 * y1 + y2;
  const delta = Math.abs(denom) > 1e-12 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
  const mean = sum / Math.max(1, count);
  return { lag: bestK + delta, value: best, sharpness: mean > 0 ? best / mean : 0 };
}

// ------------------------------------------------------------------ array geometry

export interface ArrayProfile {
  name: string;
  /** Matched against the browser's device label (case-insensitive). */
  match: RegExp;
  /** Which input channels are raw microphones, in order. */
  channels: number[];
  /** Microphone positions in metres: x + toward the candidate's left, y + toward them. */
  positions: [number, number][];
  /** 360 for planar arrays (no front/back ambiguity), 180 for linear arrays. */
  field: 180 | 360;
  /** Whether the geometry was checked on real hardware. */
  verified: boolean;
}

const circle = (n: number, r: number, offsetDeg = 0): [number, number][] =>
  Array.from({ length: n }, (_, i) => {
    const a = ((offsetDeg + (360 * i) / n) * Math.PI) / 180;
    return [r * Math.sin(a), r * Math.cos(a)];
  });

/** Known arrays, from manufacturer drawings. Orientation assumes the device's USB port
 * faces away from the candidate. None has been verified on hardware yet. */
export const PROFILES: ArrayProfile[] = [
  {
    name: "ReSpeaker USB 4-mic array",
    match: /respeaker/i,
    channels: [1, 2, 3, 4],
    positions: circle(4, 0.0323, 45),
    field: 360,
    verified: false,
  },
  {
    name: "miniDSP UMA-8",
    match: /uma-?8/i,
    channels: [1, 2, 3, 4, 5, 6],
    positions: circle(6, 0.043),
    field: 360,
    verified: false,
  },
];

export function matchProfile(label: string, channels: number): ArrayProfile | null {
  return PROFILES.find((p) => p.match.test(label) && channels > Math.max(...p.channels)) ?? null;
}

// ------------------------------------------------------------------ estimator

export interface DirectionSummary {
  state: "ok" | "lateral" | "unavailable";
  reason: string | null;
  method: "srp-phat" | "gcc-phat" | "level" | "none";
  channels: number;
  sample_rate: number;
  array: string | null;
  bearing: number | null;
  spread: number | null;
  confidence: number;
  active: number;
  side: "left" | "center" | "right" | null;
  tdoa_us: number | null;
  level_diff_db: number | null;
  bins: number[];
  field_deg: 180 | 360;
}

const STEP_DEG = 5;
const BINS = { 180: 18, 360: 36 } as const;
const r2 = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const db = (x: number) => 20 * Math.log10(Math.max(1e-9, x));

/** Assumed spacing for an unknown stereo pair, only to bound the TDOA search. */
const UNKNOWN_PAIR_MAX_M = 0.3;

export class DirectionEstimator {
  readonly sampleRate: number;
  readonly channels: number;
  readonly profile: ArrayProfile | null;
  private angles: number[] = [];
  private pairs: [number, number][] = [];
  private delays: number[][] = []; // [angle][pair] in samples
  private maxLag: number;
  private noiseDb = -70;
  private frames = 0;
  private activeFrames = 0;
  private identical = 0;
  private hist: number[];
  private smooth: number[] = [];
  private bearings: { b: number; w: number }[] = [];
  private tdoas: number[] = [];
  private levelDiffs: number[] = [];
  private sharp: number[] = [];

  constructor(sampleRate: number, channels: number, profile: ArrayProfile | null) {
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.profile = profile;
    const field = profile?.field ?? 180;
    this.hist = new Array(BINS[field]).fill(0);
    if (profile) {
      const n = profile.channels.length;
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) this.pairs.push([i, j]);
      const lo = field === 360 ? -180 : -90, hi = field === 360 ? 180 - STEP_DEG : 90;
      for (let a = lo; a <= hi; a += STEP_DEG) this.angles.push(a);
      let maxD = 0;
      for (const [i, j] of this.pairs) {
        const [xi, yi] = profile.positions[i], [xj, yj] = profile.positions[j];
        maxD = Math.max(maxD, Math.hypot(xi - xj, yi - yj));
      }
      this.maxLag = Math.ceil((maxD / SPEED_OF_SOUND) * sampleRate) + 1;
      this.delays = this.angles.map((a) => {
        const u = [Math.sin((a * Math.PI) / 180), Math.cos((a * Math.PI) / 180)];
        return this.pairs.map(([i, j]) => {
          const [xi, yi] = profile.positions[i], [xj, yj] = profile.positions[j];
          // Plane wave from u: the microphone further along u hears it first.
          const tau = ((xj - xi) * u[0] + (yj - yi) * u[1]) / SPEED_OF_SOUND;
          return tau * sampleRate;
        });
      });
    } else {
      this.maxLag = Math.ceil((UNKNOWN_PAIR_MAX_M / SPEED_OF_SOUND) * sampleRate) + 1;
    }
  }

  /** Why direction can't be measured with this input, or null. */
  static unavailableReason(channels: number): string | null {
    if (channels < 2) return `The microphone delivers ${channels} channel; sound direction needs two or more.`;
    return null;
  }

  /** One frame: one Float32Array per input channel, all the same length. */
  push(frame: Float32Array[]) {
    this.frames += 1;
    const use = this.profile ? this.profile.channels.map((c) => frame[c]) : frame.slice(0, 2);
    if (use.length < 2 || use.some((c) => !c)) return;
    const rms = use.map((c) => Math.sqrt(c.reduce((s, v) => s + v * v, 0) / c.length));
    const level = db(rms.reduce((a, b) => a + b, 0) / rms.length);
    // Slow-rising, fast-falling noise floor; only frames clearly above it are located.
    this.noiseDb = level < this.noiseDb ? level : this.noiseDb + 0.05;
    if (level < this.noiseDb + 8 || level < -65) return;
    let same = true;
    for (let i = 0; i < use[0].length && same; i += 7) same = Math.abs(use[0][i] - use[1][i]) < 1e-5;
    if (same) {
      this.identical += 1;
      return;
    }
    this.activeFrames += 1;
    const specs = use.map((c) => spectrum(c));

    if (!this.profile) {
      const r = gccPhat(specs[0], specs[1], this.sampleRate);
      const p = peakLag(r, this.maxLag);
      if (p.sharpness > 3) {
        this.tdoas.push((p.lag / this.sampleRate) * 1e6);
        this.sharp.push(p.sharpness);
      }
      this.levelDiffs.push(db(rms[0]) - db(rms[1]));
      return;
    }

    const corr = this.pairs.map(([i, j]) => gccPhat(specs[i], specs[j], this.sampleRate));
    const power = this.delays.map((ds) => ds.reduce((s, d, k) => s + at(corr[k], d), 0) / this.pairs.length);
    this.smooth = decayInto(this.smooth, power, 0.6);
    let best = 0;
    for (let k = 1; k < power.length; k++) if (power[k] > power[best]) best = k;
    const mean = power.reduce((a, b) => a + Math.max(0, b), 0) / power.length;
    const conf = power[best] > 0 ? Math.max(0, Math.min(1, (power[best] - mean) / power[best])) : 0;
    if (conf > 0.2) {
      this.bearings.push({ b: this.angles[best], w: conf });
      const field = this.profile.field;
      const bin = Math.min(this.hist.length - 1, Math.floor(((this.angles[best] + field / 2) / field) * this.hist.length));
      this.hist[bin] += conf;
    }
  }

  /** Summary of the frames since the last call; resets the window. */
  summary(): DirectionSummary {
    const base = {
      channels: this.channels,
      sample_rate: this.sampleRate,
      array: this.profile?.name ?? null,
      field_deg: (this.profile?.field ?? 180) as 180 | 360,
    };
    const frames = Math.max(1, this.frames);
    const active = r2(this.activeFrames / frames);
    const out: DirectionSummary = {
      ...base,
      state: "unavailable",
      reason: null,
      method: "none",
      bearing: null,
      spread: null,
      confidence: 0,
      active,
      side: null,
      tdoa_us: null,
      level_diff_db: null,
      bins: [],
    };
    const unavailable = DirectionEstimator.unavailableReason(this.channels);
    if (unavailable) out.reason = unavailable;
    else if (this.identical > frames / 2) {
      out.reason = "All channels carry the same signal (the device copies one microphone), so direction cannot be measured.";
    } else if (this.profile) {
      out.state = "ok";
      out.method = "srp-phat";
      const total = this.hist.reduce((a, b) => a + b, 0);
      out.bins = this.hist.map((h) => r2(total ? h / total : 0));
      if (this.bearings.length) {
        // Circular mean of the located frames, weighted by confidence.
        let sx = 0, sy = 0, w = 0;
        for (const { b, w: wt } of this.bearings) {
          sx += Math.sin((b * Math.PI) / 180) * wt;
          sy += Math.cos((b * Math.PI) / 180) * wt;
          w += wt;
        }
        const bearing = (Math.atan2(sx, sy) * 180) / Math.PI;
        const resultant = Math.hypot(sx, sy) / w;
        out.bearing = r2(bearing, 0);
        out.spread = r2(Math.min(180, (Math.sqrt(-2 * Math.log(Math.max(1e-6, resultant))) * 180) / Math.PI), 0);
        out.confidence = r2(Math.min(1, (w / this.bearings.length) * resultant));
        out.side = Math.abs(bearing) < 15 || Math.abs(bearing) > 165 ? "center" : bearing > 0 ? "left" : "right";
      } else {
        out.reason = "No sound loud enough to locate in this second.";
      }
    } else {
      out.state = "lateral";
      out.method = this.tdoas.length ? "gcc-phat" : "level";
      out.reason =
        "Microphone spacing and orientation are unknown, so only a side is estimated, assuming channel 1 is on the candidate's left.";
      const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
      if (this.tdoas.length) {
        const t = med(this.tdoas);
        out.tdoa_us = r2(t, 0);
        // Channel 1 (index 0) hearing it first (negative TDOA) means the source is on its side.
        out.side = Math.abs(t) < 25 ? "center" : t < 0 ? "left" : "right";
        out.confidence = r2(Math.min(1, (this.tdoas.length / frames) * Math.min(1, med(this.sharp) / 10)));
      }
      if (this.levelDiffs.length) out.level_diff_db = r2(Math.max(-60, Math.min(60, med(this.levelDiffs))), 1);
      if (!this.tdoas.length && out.level_diff_db !== null) {
        out.side = Math.abs(out.level_diff_db) < 2 ? "center" : out.level_diff_db > 0 ? "left" : "right";
        out.confidence = 0.1;
      }
    }
    this.frames = this.activeFrames = this.identical = 0;
    this.bearings = [];
    this.tdoas = [];
    this.levelDiffs = [];
    this.sharp = [];
    this.hist = this.hist.map((h) => h * 0.5); // the radar fades over a few seconds
    return out;
  }
}
