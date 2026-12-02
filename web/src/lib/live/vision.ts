/** On-device visual measurement with MediaPipe (face, hands, pose).
 *
 * Runs entirely in the candidate's browser on the unmirrored camera frames and produces
 * one numeric summary per second (VisualSample). No image ever leaves the device through
 * this path. No facial-expression features (blendshapes) are computed.
 *
 * Conventions (candidate's own perspective, matching the server schema):
 *   yaw  > 0  head turned toward the candidate's left (the viewer's right)
 *   pitch > 0 looking up
 *   gaze.x > 0 toward the candidate's left; gaze.y > 0 up
 */

import type {
  FaceLandmarker,
  HandLandmarker,
  NormalizedLandmark,
  PoseLandmarker,
} from "@mediapipe/tasks-vision";
import type { GazeRegion, HandRegion, HandSample, TrackerState, TrackingEvent, VisualSample } from "./protocol";

const WASM_PATH = "/mediapipe";
const MODELS = {
  face: "/models/face_landmarker.task",
  hands: "/models/hand_landmarker.task",
  pose: "/models/pose_landmarker_lite.task",
};
const TARGET_FPS = 12;
const LOW_LIGHT = 35; // mean luma (0-255) below which face tracking is reported unavailable

// Face mesh indices.
const R_EYE_OUT = 33, R_EYE_IN = 133, R_LID_UP = 159, R_LID_DOWN = 145, R_IRIS = 468;
const L_EYE_OUT = 263, L_EYE_IN = 362, L_LID_UP = 386, L_LID_DOWN = 374, L_IRIS = 473;
const FOREHEAD = 10, CHIN = 152;

const clamp = (v: number, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, v));
const deg = (rad: number) => (rad * 180) / Math.PI;
const round = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d;

interface FaceFrame {
  yaw: number;
  pitch: number;
  roll: number;
  gx: number;
  gy: number;
  conf: number;
  blinkOpen: number; // eye openness ratio
  box: { x0: number; y0: number; x1: number; y1: number };
  quality: number;
}

interface HandTrack {
  frames: number;
  seen: number;
  speedSum: number;
  gestures: number;
  fast: boolean;
  last: { x: number; y: number; t: number } | null;
  path: [number, number][];
  lastPathT: number;
  regions: Record<HandRegion, number>;
}

const newHand = (): HandTrack => ({
  frames: 0, seen: 0, speedSum: 0, gestures: 0, fast: false, last: null, path: [], lastPathT: 0,
  regions: { face: 0, torso: 0, low: 0, out: 0 },
});

function headPose(lm: NormalizedLandmark[], aspect: number) {
  // Work in a space where x, y and z share a scale (y converted to width units).
  const p = (i: number) => ({ x: lm[i].x, y: lm[i].y / aspect, z: lm[i].z });
  const r = p(R_EYE_OUT), l = p(L_EYE_OUT), top = p(FOREHEAD), chin = p(CHIN);
  const yaw = deg(Math.atan2(l.z - r.z, l.x - r.x));
  const pitch = deg(Math.atan2(-(chin.z - top.z), chin.y - top.y));
  const roll = deg(Math.atan2(l.y - r.y, l.x - r.x));
  return { yaw, pitch, roll };
}

function eye(lm: NormalizedLandmark[], a: number, b: number, up: number, down: number, iris: number) {
  const x0 = Math.min(lm[a].x, lm[b].x), x1 = Math.max(lm[a].x, lm[b].x);
  const width = x1 - x0 || 1e-6;
  const h = (lm[iris].x - x0) / width; // 0 = image-left corner, 1 = image-right corner
  const height = lm[down].y - lm[up].y;
  const v = height > 1e-6 ? (lm[iris].y - lm[up].y) / height : 0.5;
  return { h, v, open: Math.abs(height) / width };
}

function analyseFace(lm: NormalizedLandmark[], aspect: number): FaceFrame {
  const { yaw, pitch, roll } = headPose(lm, aspect);
  const re = eye(lm, R_EYE_OUT, R_EYE_IN, R_LID_UP, R_LID_DOWN, R_IRIS);
  const le = eye(lm, L_EYE_IN, L_EYE_OUT, L_LID_UP, L_LID_DOWN, L_IRIS);
  const open = (re.open + le.open) / 2;
  // Iris toward image-right means looking toward the candidate's left: positive x.
  const eyeX = ((re.h + le.h) / 2 - 0.5) * 2;
  const eyeY = (0.5 - (re.v + le.v) / 2) * 2;
  const gx = clamp(yaw / 40 + eyeX * 0.8);
  const gy = clamp(pitch / 30 + eyeY * 0.5);
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const p of lm) {
    if (p.x < x0) x0 = p.x;
    if (p.x > x1) x1 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.y > y1) y1 = p.y;
  }
  const frontal = clamp(1 - Math.abs(yaw) / 60, 0, 1);
  const eyesOpen = clamp((open - 0.12) / 0.15, 0, 1);
  const size = clamp((x1 - x0) / 0.18, 0, 1);
  return {
    yaw, pitch, roll, gx, gy,
    conf: frontal * eyesOpen * (0.5 + 0.5 * size),
    blinkOpen: open,
    box: { x0, y0, x1, y1 },
    quality: size,
  };
}

function regionOf(gx: number, gy: number): GazeRegion {
  if (Math.abs(gx) < 0.45 && Math.abs(gy) < 0.5) return "center";
  if (Math.abs(gx) / 0.45 >= Math.abs(gy) / 0.5) return gx > 0 ? "left" : "right";
  return gy > 0 ? "up" : "down";
}

export interface VisionCallbacks {
  onSample: (s: VisualSample) => void;
  onTracking: (e: TrackingEvent) => void;
}

export class VisionTracker {
  private face: FaceLandmarker | null = null;
  private hands: HandLandmarker | null = null;
  private pose: PoseLandmarker | null = null;
  private state: Record<"face" | "hands" | "pose", TrackerState> = { face: "off", hands: "off", pose: "off" };
  private reason: string | null = null;
  private running = false;
  /** While paused (camera switched off) nothing is measured or sent. */
  paused = false;
  private timer: number | null = null;
  private secondTimer: number | null = null;
  private lastTs = 0;
  private frame = 0;
  private canvas = document.createElement("canvas");
  private lowLight = false;
  // Per-second accumulators.
  private n = 0;
  private faceSeen = 0;
  private maxFaces = 0;
  private qualitySum = 0;
  private faces: FaceFrame[] = [];
  private poseFrames = 0;
  private bodySeen = 0;
  private shoulders: { tilt: number; cx: number; scale: number }[] = [];
  private left = newHand();
  private right = newHand();
  private region: GazeRegion = "center";
  private transitions = 0;
  private blinks = 0;
  private eyesClosed = false;
  private lastFaceBox: FaceFrame["box"] | null = null;
  private lastShoulderY: number | null = null;
  private lastHipY: number | null = null;

  constructor(private video: HTMLVideoElement, private cb: VisionCallbacks) {}

  async start() {
    this.running = true;
    const vision = await import("@mediapipe/tasks-vision");
    const fileset = await vision.FilesetResolver.forVisionTasks(WASM_PATH);
    // GPU first; fall back to CPU where WebGL isn't available.
    const load = async <T,>(key: "face" | "hands" | "pose", make: (delegate: "GPU" | "CPU") => Promise<T>): Promise<T | null> => {
      for (const delegate of ["GPU", "CPU"] as const) {
        try {
          const t = await make(delegate);
          this.state[key] = "ok";
          this.cb.onTracking({ tracker: key, state: "started" });
          return t;
        } catch {
          // try the next delegate
        }
      }
      this.state[key] = "unavailable";
      this.reason = "a tracking model failed to load";
      this.cb.onTracking({ tracker: key, state: "unavailable", reason: "model failed to load" });
      return null;
    };
    const base = (path: string, delegate: "GPU" | "CPU") => ({ modelAssetPath: path, delegate });
    [this.face, this.hands, this.pose] = await Promise.all([
      load("face", (d) =>
        vision.FaceLandmarker.createFromOptions(fileset, {
          baseOptions: base(MODELS.face, d), runningMode: "VIDEO", numFaces: 3,
          outputFaceBlendshapes: false, outputFacialTransformationMatrixes: false,
        }),
      ),
      load("hands", (d) =>
        vision.HandLandmarker.createFromOptions(fileset, {
          baseOptions: base(MODELS.hands, d), runningMode: "VIDEO", numHands: 2,
        }),
      ),
      load("pose", (d) =>
        vision.PoseLandmarker.createFromOptions(fileset, {
          baseOptions: base(MODELS.pose, d), runningMode: "VIDEO", numPoses: 1,
        }),
      ),
    ]);
    if (!this.running) return this.dispose();
    this.timer = window.setInterval(() => this.tick(), 1000 / TARGET_FPS);
    this.secondTimer = window.setInterval(() => this.flush(), 1000);
  }

  private luma(): number {
    const w = 32, h = 18;
    this.canvas.width = w;
    this.canvas.height = h;
    const ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return 255;
    ctx.drawImage(this.video, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    return sum / (w * h);
  }

  private tick() {
    const v = this.video;
    if (!this.running || this.paused || v.readyState < 2 || !v.videoWidth) return;
    let ts = performance.now();
    if (ts <= this.lastTs) ts = this.lastTs + 1;
    this.lastTs = ts;
    this.frame += 1;
    this.n += 1;
    const aspect = v.videoHeight / v.videoWidth;

    if (this.face) {
      const r = this.face.detectForVideo(v, ts);
      const count = r.faceLandmarks.length;
      this.maxFaces = Math.max(this.maxFaces, count);
      if (count > 0) {
        // The largest face is taken as the candidate's.
        const f = r.faceLandmarks
          .map((lm) => analyseFace(lm, aspect))
          .sort((a, b) => b.box.x1 - b.box.x0 - (a.box.x1 - a.box.x0))[0];
        this.faceSeen += 1;
        this.qualitySum += f.quality;
        this.lastFaceBox = f.box;
        const closed = f.blinkOpen < 0.16;
        if (closed && !this.eyesClosed) this.blinks += 1;
        this.eyesClosed = closed;
        if (!closed) {
          this.faces.push(f);
          const region = f.conf >= 0.3 ? regionOf(f.gx, f.gy) : this.region;
          if (region !== this.region) this.transitions += 1;
          this.region = region;
        }
      }
    }

    if (this.pose && this.frame % 2 === 0) {
      const r = this.pose.detectForVideo(v, ts);
      this.poseFrames += 1;
      const lm = r.landmarks[0];
      if (lm && lm[11].visibility > 0.5 && lm[12].visibility > 0.5) {
        this.bodySeen += 1;
        const l = lm[11], rt = lm[12];
        this.shoulders.push({
          tilt: deg(Math.atan2((l.y - rt.y) * aspect, l.x - rt.x)),
          cx: ((l.x + rt.x) / 2) * 2 - 1,
          scale: Math.abs(l.x - rt.x),
        });
        this.lastShoulderY = (l.y + rt.y) / 2;
        this.lastHipY = lm[23].visibility > 0.4 && lm[24].visibility > 0.4 ? (lm[23].y + lm[24].y) / 2 : null;
      }
    }

    if (this.hands) {
      const r = this.hands.detectForVideo(v, ts);
      this.left.frames += 1;
      this.right.frames += 1;
      r.landmarks.forEach((lm, i) => {
        const side = r.handedness[i]?.[0]?.categoryName;
        const track = side === "Left" ? this.left : side === "Right" ? this.right : null;
        if (!track) return;
        const w = lm[0];
        track.seen += 1;
        if (track.last) {
          const dt = (ts - track.last.t) / 1000;
          if (dt > 0 && dt < 0.5) {
            const speed = Math.hypot(w.x - track.last.x, (w.y - track.last.y) * aspect) / dt;
            track.speedSum += speed;
            if (!track.fast && speed > 0.6) track.gestures += 1;
            track.fast = speed > 0.6 ? true : speed < 0.3 ? false : track.fast;
          }
        }
        track.last = { x: w.x, y: w.y, t: ts };
        if (ts - track.lastPathT > 125 && track.path.length < 8) {
          track.path.push([round(clamp(w.x, 0, 1)), round(clamp(w.y, 0, 1))]);
          track.lastPathT = ts;
        }
        track.regions[this.handRegion(w.x, w.y)] += 1;
      });
    }
  }

  private handRegion(x: number, y: number): HandRegion {
    const f = this.lastFaceBox;
    if (f) {
      const padX = (f.x1 - f.x0) * 0.3, padY = (f.y1 - f.y0) * 0.3;
      if (x > f.x0 - padX && x < f.x1 + padX && y > f.y0 - padY && y < f.y1 + padY) return "face";
    }
    const lowLine = this.lastHipY ?? (f ? f.y1 + (f.y1 - f.y0) * 3 : 0.9);
    return y > lowLine ? "low" : "torso";
  }

  private handSample(t: HandTrack): HandSample | null {
    if (t.frames === 0) return null;
    const visible = t.seen / t.frames;
    const top = (Object.entries(t.regions) as [HandRegion, number][]).sort((a, b) => b[1] - a[1])[0];
    return {
      visible: round(visible),
      activity: round(clamp(t.seen ? t.speedSum / t.seen / 1.0 : 0, 0, 1)),
      gestures: Math.min(30, t.gestures),
      path: t.path,
      region: t.seen === 0 ? "out" : top[0],
    };
  }

  private flush() {
    if (!this.running) return;
    if (this.paused) {
      this.n = 0;
      return;
    }
    const elapsedFps = this.n;
    const light = this.luma();
    const wasLow = this.lowLight;
    this.lowLight = light < LOW_LIGHT;
    if (this.lowLight !== wasLow && this.face) {
      this.cb.onTracking(
        this.lowLight
          ? { tracker: "face", state: "unavailable", reason: "low light" }
          : { tracker: "face", state: "resumed" },
      );
    }
    const faceState: TrackerState = this.face ? (this.lowLight && this.faceSeen === 0 ? "unavailable" : "ok") : this.state.face;
    const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const fs = this.faces;
    const head = fs.length
      ? { yaw: round(mean(fs.map((f) => f.yaw)), 1), pitch: round(mean(fs.map((f) => f.pitch)), 1), roll: round(mean(fs.map((f) => f.roll)), 1) }
      : null;
    const gx = mean(fs.map((f) => f.gx)), gy = mean(fs.map((f) => f.gy));
    const onScreen = fs.length ? fs.filter((f) => regionOf(f.gx, f.gy) === "center").length / fs.length : 0;
    const gaze = fs.length
      ? {
          region: mean(fs.map((f) => f.conf)) >= 0.3 ? regionOf(gx, gy) : ("unknown" as const),
          x: round(clamp(gx)),
          y: round(clamp(gy)),
          confidence: round(clamp(mean(fs.map((f) => f.conf)), 0, 1)),
          on_screen: round(onScreen),
          transitions: Math.min(60, this.transitions),
          blinks: Math.min(20, this.blinks),
        }
      : null;
    const sh = this.shoulders;
    const sample: VisualSample = {
      fps: Math.min(120, elapsedFps),
      trackers: {
        face: faceState,
        hands: this.state.hands,
        pose: this.state.pose,
        reason: faceState === "unavailable" ? "low light" : this.reason,
      },
      face_visible: this.n ? round(this.faceSeen / this.n) : 0,
      faces: Math.min(6, this.maxFaces),
      face_quality: this.faceSeen ? round(this.qualitySum / this.faceSeen) : 0,
      head,
      gaze,
      body_visible: this.poseFrames ? round(this.bodySeen / this.poseFrames) : 0,
      posture: sh.length
        ? {
            shoulders_visible: round(this.bodySeen / Math.max(1, this.poseFrames)),
            shoulder_tilt: round(mean(sh.map((s) => s.tilt)), 1),
            center_x: round(clamp(mean(sh.map((s) => s.cx)))),
            scale: round(clamp(mean(sh.map((s) => s.scale)), 0, 1)),
          }
        : null,
      left_hand: this.handSample(this.left),
      right_hand: this.handSample(this.right),
    };
    if (this.n > 0) this.cb.onSample(sample);
    // Reset the window (keep continuity state: last positions, current gaze region).
    this.n = this.faceSeen = this.maxFaces = this.qualitySum = this.poseFrames = this.bodySeen = 0;
    this.faces = [];
    this.shoulders = [];
    this.transitions = this.blinks = 0;
    for (const t of [this.left, this.right]) {
      Object.assign(t, { frames: 0, seen: 0, speedSum: 0, gestures: 0, path: [], regions: { face: 0, torso: 0, low: 0, out: 0 } });
    }
  }

  stop() {
    this.running = false;
    this.dispose();
  }

  private dispose() {
    if (this.timer !== null) clearInterval(this.timer);
    if (this.secondTimer !== null) clearInterval(this.secondTimer);
    this.timer = this.secondTimer = null;
    this.face?.close();
    this.hands?.close();
    this.pose?.close();
    this.face = this.hands = this.pose = null;
  }
}
