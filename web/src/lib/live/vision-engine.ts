/** On-device visual measurement with MediaPipe (face mesh with irises, hands, pose).
 *
 * Runs inside a dedicated worker (vision.worker.ts), never on the page's main thread, so
 * rendering the video and the page stays smooth whatever the models cost. Frames come
 * straight from the camera track with their capture times; nothing here touches the DOM.
 *
 *   face + eyes  up to 30 fps  (blink timing needs a high rate)
 *   hands        up to 30 fps  (shares the time left in each frame with body)
 *   body (pose)  up to 30 fps
 *
 * Not every frame goes through every model: FrameScheduler gives the face model priority
 * and fits hands and body into the remaining frame budget, learnt from measured run times.
 * Each model runs on the GPU (WebGL in the worker) and falls back to the CPU (WASM).
 *
 * Everything is timed by the frame's capture time, not by when it was processed, so skipped
 * or late frames don't distort blink durations, speeds or the overlay's alignment.
 *
 * Outputs: one numeric summary per second (VisualSample, with the rates actually measured),
 * and landmark positions for the interviewer's overlay (Overlay, relayed live and never
 * stored). No image leaves the device through this path, and no facial-expression features
 * (blendshapes) are computed.
 *
 * Conventions (candidate's own perspective, matching the server schema):
 *   yaw  > 0  head turned toward the candidate's left (the viewer's right)
 *   pitch > 0 looking up
 *   gaze.x > 0 toward the candidate's left; gaze.y > 0 up
 */

import type {
  FaceLandmarker,
  ObjectDetector,
  HandLandmarker,
  NormalizedLandmark,
  PoseLandmarker,
} from "@mediapipe/tasks-vision";
import { OneEuro } from "./filters.ts";
import { type CheckSample, type GazeCheckResult, scoreCheck } from "./gaze-check.ts";
import { FrameScheduler, type ModelKey } from "./frame-scheduler.ts";
import { type GazeChange, GazeClassifier } from "./gaze.ts";
import {
  applyCalibration,
  BlinkDetector,
  type Calibration,
  type CalibrationSample,
  clamp,
  eyeGeometry,
  type EyeGeometry,
  fitCalibration,
  binocular,
  combineGaze,
  type EyeEstimate,
  eyeOffsets,
  eyeRotation,
  headFrame,
  NeutralBaseline,
  gazeConfidence,
  IrisSmoother,
  L_CONTOUR,
  L_IRIS,
  lossReason,
  R_CONTOUR,
  R_IRIS,
} from "./ocular.ts";
import type {
  EyeMeasure,
  Eyes,
  GazeRegion,
  HandRegion,
  HandSample,
  Overlay,
  PipelineInfo,
  TrackerState,
  TrackingEvent,
  VisionRates,
  VisualSample,
} from "./protocol";

type Vision = typeof import("@mediapipe/tasks-vision");
export type FrameImage = VideoFrame | ImageBitmap;

const MODELS = {
  face: "/models/face_landmarker.task",
  hands: "/models/hand_landmarker.task",
  pose: "/models/pose_landmarker_lite.task",
  objects: "/models/efficientdet_lite0.tflite",
};

// ---------------------------------------------------------- objects besides the candidate
//
// Only these count. The detector knows eighty everyday things, and most of them belong on a
// desk: a cup, a chair, a plant, the keyboard and the monitor of the computer the exam is
// being sat on. Flagging those would blur the exam every few seconds for no reason, so the
// list is the few that do not belong in front of someone sitting an exam. Add to it here.
const WATCHED_OBJECTS = new Set(["cell phone", "book", "remote", "tablet"]);
/** How sure the detector has to be. Lower catches more and is wrong more often. */
const OBJECT_SCORE = 0.45;
const LOW_LIGHT = 35; // mean luma (0-255) below which face tracking is reported unavailable
const CALIBRATION_MAX_ERROR = 0.2; // share of screen width; worse fits are not used
const EYE_LIGHT_EVERY_MS = 200;
const PEOPLE_EVERY_MS = 1000;
const FRESH_MS = 400; // hand and body points older than this are not drawn
/** Blink durations whose start or end is uncertain by more than this are counted as blinks
 * but left out of the duration list (frames were missing around them). */
const BLINK_TIMING_MAX_UNCERTAINTY_MS = 70;

// Face mesh indices for head pose.
const R_EYE_OUT = 33, L_EYE_OUT = 263, FOREHEAD = 10, CHIN = 152, NOSE_TIP = 1;
const POSE_POINTS = [0, 11, 12, 13, 14, 15, 16, 23, 24];

const deg = (rad: number) => (rad * 180) / Math.PI;
const rad = (d: number) => (d * Math.PI) / 180;
const round = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const pt = (p: { x: number; y: number }): [number, number] => [round(clamp(p.x, -0.5, 1.5)), round(clamp(p.y, -0.5, 1.5))];
const imageSize = (img: FrameImage) =>
  "displayWidth" in img ? { w: img.displayWidth, h: img.displayHeight } : { w: img.width, h: img.height };

type Box = { x0: number; y0: number; x1: number; y1: number };

function headPose(lm: NormalizedLandmark[], aspect: number) {
  // Work in a space where x, y and z share a scale (y converted to width units: aspect is
  // height / width).
  const p = (i: number) => ({ x: lm[i].x, y: lm[i].y * aspect, z: lm[i].z });
  const r = p(R_EYE_OUT), l = p(L_EYE_OUT), top = p(FOREHEAD), chin = p(CHIN);
  return {
    yaw: deg(Math.atan2(l.z - r.z, l.x - r.x)),
    pitch: deg(Math.atan2(-(chin.z - top.z), chin.y - top.y)),
    roll: deg(Math.atan2(l.y - r.y, l.x - r.x)),
  };
}

function boxOf(lm: NormalizedLandmark[]): Box {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const p of lm) {
    if (p.x < x0) x0 = p.x;
    if (p.x > x1) x1 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.y > y1) y1 = p.y;
  }
  return { x0, y0, x1, y1 };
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

export interface EngineCallbacks {
  onSample: (s: VisualSample) => void;
  onTracking: (e: TrackingEvent) => void;
  /** Landmarks for the overlay, with the capture time of the frame they came from. */
  onOverlay: (o: Overlay, captureMs: number) => void;
  /** The approximate gaze direction changed, starting at captureMs. */
  onGaze: (change: GazeChange) => void;
}

export class VisionEngine {
  private face: FaceLandmarker | null = null;
  private people: FaceLandmarker | null = null;
  private objects: ObjectDetector | null = null;
  private hands: HandLandmarker | null = null;
  private pose: PoseLandmarker | null = null;
  private state: Record<ModelKey, TrackerState> = { face: "off", hands: "off", pose: "off" };
  private runsOn: Record<ModelKey, "gpu" | "cpu" | "none"> = { face: "none", hands: "none", pose: "none" };
  private reason: string | null = null;
  readonly sched = new FrameScheduler();
  paused = false;
  private lastTs: Record<ModelKey | "people", number> = { face: -1, hands: -1, pose: -1, people: -1 };
  private light: OffscreenCanvas | null = null;
  private lowLight = false;
  private luma: number | null = null;
  private lumaAt = -Infinity;
  private peopleAt = -Infinity;
  private objectsAt = -Infinity;
  private objectsSeen = 0;
  private lightAt = -Infinity;
  private frameInterval = 33;
  private lastCapture = -1;

  // Per-second measured rates.
  private win = { camera: 0, skipped: 0, face: 0, hands: 0, pose: 0, faceMs: 0, handsMs: 0, poseMs: 0, latency: 0, intervals: [] as number[] };
  private lastFaceCapture = -1;

  // Per-second accumulators (face).
  private faceFrames = 0;
  private faceSeen = 0;
  private maxFaces = 0;
  private qualitySum = 0;
  private heads: { yaw: number; pitch: number; roll: number }[] = [];
  private gazes: { yaw: number; pitch: number; conf: number; region: GazeRegion; sx: number | null; sy: number | null; eyeYaw: number; eyePitch: number }[] = [];
  private gaze = new GazeClassifier();
  private changesAtWindowStart = 0;
  private lastFaceBox: Box | null = null;

  // Eyes.
  private blink = new BlinkDetector();
  private openL = new BlinkDetector();
  private openR = new BlinkDetector();
  private irisL = new IrisSmoother();
  private irisR = new IrisSmoother();
  private neutralL = new NeutralBaseline();
  private neutralR = new NeutralBaseline();
  private lidL = new OneEuro(1.5, 0.05);
  private lidR = new OneEuro(1.5, 0.05);
  private headYawF = new OneEuro(1.2, 0.04);
  private headPitchF = new OneEuro(1.2, 0.04);
  private lastEyeT = -1;
  // Guided gaze check: frames recorded per step, and the eye gain it found.
  private check: { step: string; from: number } | null = null;
  private checkSamples: CheckSample[] = [];
  private eyeGain = { yaw: 1, pitch: 1 };
  // Smooth jitter at rest (1.2 Hz cut-off) while following quick eye movements with little
  // lag (the cut-off rises with speed).
  private gazeYaw = new OneEuro(1.2, 0.04);
  private gazePitch = new OneEuro(1.2, 0.04);
  private eyeAcc = { tracked: 0, reasons: new Map<string, number>(), blinks: 0, blinkMs: [] as number[], closedMs: 0, unavailableMs: 0, luma: [] as number[], glare: [] as number[] };
  private perEye: Record<"left" | "right", { tracked: number; open: number[]; ear: number[]; ix: number[]; iy: number[]; px: number[]; yaw: number[]; pitch: number[] }> = {
    left: { tracked: 0, open: [], ear: [], ix: [], iy: [], px: [], yaw: [], pitch: [] },
    right: { tracked: 0, open: [], ear: [], ix: [], iy: [], px: [], yaw: [], pitch: [] },
  };
  private eyeLight: { luma: number; glare: number } | null = null;
  private calibration: Calibration | null = null;
  private calibrating: { sx: number; sy: number; from: number } | null = null;
  private calSamples: CalibrationSample[] = [];

  // Pose and hands.
  private poseFrames = 0;
  private bodySeen = 0;
  private shoulders: { tilt: number; cx: number; scale: number }[] = [];
  private lastHipY: number | null = null;
  private left = newHand();
  private right = newHand();

  // Latest landmark positions for the overlay.
  private ov: Overlay = {
    eyes_state: "off", left_eye: null, right_eye: null, face_box: null, hands: [], pose: [], gaze_confidence: 0,
  };
  private handsAt = -Infinity;
  private poseAt = -Infinity;

  constructor(private cb: EngineCallbacks) {}

  /** Load the models one after another (parallel GPU set-up can exhaust WebGL contexts). */
  async load(
    vision: Vision,
    wasmBase: string,
    moduleWorker: boolean,
    faceOnly = false,
    /** Also look for objects that do not belong in front of someone sitting an exam, and
     * count other faces even when only the face model is loaded. Off unless asked for: the
     * object model is another 7 MB to download and more work every second, and only an exam
     * has a reason to want it. */
    watchOthers = false,
  ) {
    // Classic workers load MediaPipe's WASM glue with importScripts; module workers need
    // its ES-module build.
    const fileset = await vision.FilesetResolver.forVisionTasks(wasmBase, moduleWorker);
    const load = async <T,>(key: ModelKey | "people", make: (delegate: "GPU" | "CPU") => Promise<T>): Promise<T | null> => {
      for (const delegate of ["GPU", "CPU"] as const) {
        try {
          const t = await make(delegate);
          if (key !== "people") {
            this.state[key] = "ok";
            this.runsOn[key] = delegate === "GPU" ? "gpu" : "cpu";
            this.cb.onTracking({ tracker: key, state: "started" });
          }
          return t;
        } catch {
          // try the next delegate
        }
      }
      if (key !== "people") {
        this.state[key] = "unavailable";
        this.reason = "a tracking model failed to load";
        this.cb.onTracking({ tracker: key, state: "unavailable", reason: "model failed to load" });
      }
      return null;
    };
    const base = (path: string, delegate: "GPU" | "CPU") => ({ modelAssetPath: path, delegate });
    // One face per frame: with more, MediaPipe re-runs face detection on every frame
    // looking for the others. Other people in view are counted separately, once a second.
    this.face = await load("face", (d) =>
      vision.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: base(MODELS.face, d), runningMode: "VIDEO", numFaces: 1,
        outputFaceBlendshapes: false, outputFacialTransformationMatrixes: false,
      }),
    );
    if (!faceOnly) {
      this.hands = await load("hands", (d) =>
        vision.HandLandmarker.createFromOptions(fileset, { baseOptions: base(MODELS.hands, d), runningMode: "VIDEO", numHands: 2 }),
      );
      this.pose = await load("pose", (d) =>
        vision.PoseLandmarker.createFromOptions(fileset, { baseOptions: base(MODELS.pose, d), runningMode: "VIDEO", numPoses: 1 }),
      );
    }
    if (this.face) {
      // Counting other faces follows `faceOnly`, as it always has: an interview counts them
      // and an exam did not until it was asked to watch for other people, which it does by
      // asking for `watchOthers`.
      if (!faceOnly || watchOthers) this.people = await load("people", (d) =>
        vision.FaceLandmarker.createFromOptions(fileset, {
          baseOptions: base(MODELS.face, d), runningMode: "IMAGE", numFaces: 3,
          outputFaceBlendshapes: false, outputFacialTransformationMatrixes: false,
        }),
      );
      // Looking for objects is only ever asked for, never assumed: it is another model to
      // download and more work every second, and only an exam has a reason to want it.
      if (watchOthers) {
        this.objects = await load("people", (d) =>
          vision.ObjectDetector.createFromOptions(fileset, {
            baseOptions: base(MODELS.objects, d),
            runningMode: "IMAGE",
            scoreThreshold: OBJECT_SCORE,
            maxResults: 8,
          }),
        );
      }
      this.cb.onTracking({ tracker: "eyes", state: "started" });
    }
    this.sched.enable("face", this.face !== null);
    this.sched.enable("hands", this.hands !== null);
    this.sched.enable("pose", this.pose !== null);
  }

  get loaded() {
    return this.face !== null || this.hands !== null || this.pose !== null;
  }

  /** Model timestamps must strictly increase per model. */
  private ts(key: ModelKey | "people", t: number): number {
    const v = t <= this.lastTs[key] ? this.lastTs[key] + 0.01 : t;
    this.lastTs[key] = v;
    return v;
  }

  /** A camera frame was read but replaced by a newer one before it could be processed. */
  skipped(n = 1) {
    if (!this.paused) {
      this.win.skipped += n;
      this.win.camera += n;
    }
  }

  /** Process one camera frame captured at captureMs (worker clock). The caller closes it. */
  process(img: FrameImage, captureMs: number, receivedMs: number) {
    if (this.paused || !this.loaded) return;
    const { w, h } = imageSize(img);
    if (!w || !h) return;
    this.win.camera += 1;
    if (this.lastCapture >= 0) {
      const d = captureMs - this.lastCapture;
      if (d > 0 && d < 1000) this.frameInterval = this.frameInterval * 0.9 + d * 0.1;
    }
    this.lastCapture = captureMs;

    if (captureMs - this.lumaAt >= 1000) {
      this.luma = this.measureLuma(img, w, h);
      this.lumaAt = captureMs;
    }
    if (this.people && captureMs - this.peopleAt >= PEOPLE_EVERY_MS) {
      this.peopleAt = captureMs;
      try {
        this.maxFaces = Math.max(this.maxFaces, this.people.detect(img).faceLandmarks.length);
      } catch {
        // counting other people is best-effort; the main face pipeline is unaffected
      }
    }
    if (this.objects && captureMs - this.objectsAt >= PEOPLE_EVERY_MS) {
      this.objectsAt = captureMs;
      try {
        const found = this.objects.detect(img).detections;
        // What is in the picture right now, not a running total: the warning has to clear
        // as soon as the thing is put away.
        this.objectsSeen = found.filter((d) =>
          d.categories.some(
            (c) => c.score >= OBJECT_SCORE && WATCHED_OBJECTS.has(c.categoryName.toLowerCase()),
          ),
        ).length;
      } catch {
        // looking for objects is best-effort too; the main face pipeline is unaffected
      }
    }

    let faceRan = false;
    for (const key of this.sched.plan(captureMs, this.frameInterval)) {
      const t0 = performance.now();
      if (key === "face") faceRan = this.faceStep(img, captureMs, w, h);
      else if (key === "hands") this.handsStep(img, captureMs, w, h);
      else this.poseStep(img, captureMs, w, h);
      const ms = performance.now() - t0;
      this.sched.done(key, captureMs, ms);
      this.win[key] += 1;
      this.win[`${key}Ms`] += ms;
    }
    if (faceRan) this.win.latency += performance.now() - receivedMs;
    if (faceRan || (!this.face && (this.handsAt === captureMs || this.poseAt === captureMs))) {
      this.ov.hands = captureMs - this.handsAt > FRESH_MS ? [] : this.ov.hands;
      this.ov.pose = captureMs - this.poseAt > FRESH_MS ? [] : this.ov.pose;
      this.cb.onOverlay({ ...this.ov }, captureMs);
    }
  }

  // ---------------------------------------------------------------- face and eyes

  private faceStep(img: FrameImage, captureMs: number, w: number, h: number): boolean {
    if (!this.face) return false;
    const ts = this.ts("face", captureMs);
    const aspect = h / w;
    const r = this.face.detectForVideo(img, ts);
    if (this.lastFaceCapture >= 0) this.win.intervals.push(captureMs - this.lastFaceCapture);
    this.lastFaceCapture = captureMs;
    this.faceFrames += 1;
    const lm = r.faceLandmarks[0];
    if (!lm) {
      this.maxFaces = Math.max(this.maxFaces, 0);
      this.eyeLost("no face in view", captureMs);
      return true;
    }
    this.maxFaces = Math.max(this.maxFaces, 1);
    const box = boxOf(lm);
    const size = clamp((box.x1 - box.x0) / 0.18, 0, 1);
    this.faceSeen += 1;
    this.qualitySum += size;
    this.lastFaceBox = box;
    const head = headPose(lm, aspect);
    this.heads.push(head);
    this.ov.face_box = [round(box.x0), round(box.y0), round(box.x1), round(box.y1)];

    if (lm.length < 478) {
      this.eyeLost("this face model has no iris points", captureMs);
      return true;
    }
    const L = eyeGeometry(lm, "left", w, h);
    const R = eyeGeometry(lm, "right", w, h);
    if (captureMs - this.lightAt >= EYE_LIGHT_EVERY_MS) {
      this.eyeLight = this.measureEyeLight(img, w, h, [L.box, R.box]);
      this.lightAt = captureMs;
    }
    const quality = {
      faceFound: true,
      headYaw: head.yaw,
      irisPx: (L.irisPx + R.irisPx) / 2,
      eyeWidthPx: (L.widthPx + R.widthPx) / 2,
      eyeLuma: this.eyeLight?.luma ?? null,
      glare: this.eyeLight?.glare ?? null,
    };
    const reason = lossReason(quality);
    const contour = (idx: number[]) => idx.map((i) => pt(lm[i]));
    if (reason) {
      this.eyeLost(reason, captureMs);
      this.ov.eyes_state = "lost";
      this.ov.left_eye = { contour: contour(L_CONTOUR), iris: [], gaze: null, open: true };
      this.ov.right_eye = { contour: contour(R_CONTOUR), iris: [], gaze: null, open: true };
      return true;
    }

    // Eyelids and blinks (relative to this person's own open-eye level), timed by capture.
    const both = this.blink.update((L.ear + R.ear) / 2, captureMs);
    const oL = this.openL.update(L.ear, captureMs).openness;
    const oR = this.openR.update(R.ear, captureMs).openness;
    const ev = both.event;
    if (ev?.kind === "blink") {
      this.eyeAcc.blinks += 1;
      if (ev.uncertaintyMs <= BLINK_TIMING_MAX_UNCERTAINTY_MS) this.eyeAcc.blinkMs.push(Math.min(2000, ev.durationMs));
    }
    if (ev?.kind === "closure" && ev.uncertaintyMs <= BLINK_TIMING_MAX_UNCERTAINTY_MS) {
      this.eyeAcc.closedMs = Math.max(this.eyeAcc.closedMs, Math.min(1000, ev.durationMs));
    }
    const closed = this.blink.closed;
    this.eyeAcc.tracked += 1;
    if (this.eyeLight) {
      this.eyeAcc.luma.push(this.eyeLight.luma);
      this.eyeAcc.glare.push(this.eyeLight.glare);
    }
    this.ov.eyes_state = "ok";

    // Each eye is measured in the head's own frame, so its rotation within the head is
    // independent of where the head points. Head pose is a separate measurement.
    const frame = headFrame(lm, aspect);
    const hYaw = this.headYawF.filter(head.yaw, captureMs);
    const hPitch = this.headPitchF.filter(head.pitch, captureMs);
    const eyeGaze: Record<"left" | "right", { yaw: number; pitch: number } | null> = { left: null, right: null };
    const measureEye = (side: "left" | "right", g: EyeGeometry, open: number, sm: IrisSmoother, lidF: OneEuro, nb: NeutralBaseline): EyeEstimate | null => {
      const acc = this.perEye[side];
      acc.tracked += 1;
      acc.open.push(open);
      acc.ear.push(g.ear);
      acc.px.push(g.irisPx);
      acc.ix.push(g.irisX);
      acc.iy.push(g.irisY);
      // A closed or mostly closed lid hides the iris: no estimate from this eye.
      if (closed || open <= 0.5) return null;
      const raw = eyeOffsets(lm, side, frame);
      const s = sm.update(raw.x, raw.y, captureMs);
      const off = { x: s.x, y: s.y, lid: lidF.filter(raw.lid, captureMs) };
      nb.push(off, captureMs, hYaw, hPitch);
      const rot = eyeRotation(off, nb.value ?? off);
      acc.yaw.push(rot.yaw);
      acc.pitch.push(rot.pitch);
      eyeGaze[side] = rot;
      // The eye turned away from the camera looks narrower and is measured less well.
      return { ...rot, weight: open * g.widthPx };
    };
    const eL = measureEye("left", L, oL, this.irisL, this.lidL, this.neutralL);
    const eR = measureEye("right", R, oR, this.irisR, this.lidR, this.neutralR);
    const bino = binocular(eL, eR);
    const dt = this.lastEyeT >= 0 ? Math.min(100, Math.max(0, captureMs - this.lastEyeT)) : 0;
    this.lastEyeT = captureMs;

    const headOv = { head_yaw: round(clamp(hYaw, -180, 180), 1), head_pitch: round(clamp(hPitch, -180, 180), 1), head_roll: round(clamp(head.roll, -180, 180), 1) };
    this.ov.head_origin = pt(lm[NOSE_TIP]);
    this.ov.head_vec = [round(clamp(Math.sin(rad(hYaw)))), round(clamp(-Math.sin(rad(hPitch))))];
    this.ov.eyes_reason = null;
    if (!bino) {
      // Eyes closed (a blink) or not measurable: no direction is given rather than one invented.
      const why = closed || (oL <= 0.5 && oR <= 0.5) ? "eyes closed (blink)" : "eyes not measurable";
      this.eyeAcc.unavailableMs += dt;
      this.recordCheck(captureMs, false, null, null, hYaw, hPitch);
      const change = this.gaze.update({ kind: "lost", reason: why }, captureMs);
      if (change) this.cb.onGaze(change);
      this.ov.gaze_confidence = 0;
      this.ov.gaze = {
        direction: this.gaze.direction,
        since_ms: Math.min(3_600_000, Math.round(this.gaze.heldMs(captureMs))),
        yaw: null, pitch: null, confidence: 0, screen: null,
        calibration_error: this.calibration ? round(clamp(this.calibration.error, 0, 1)) : null,
        available: false, unavailable_reason: why,
        eye_yaw: null, eye_pitch: null, ...headOv, eyes_used: null, disagreement: false,
      };
    } else {
      const rawYaw = this.gazeYaw.filter(bino.yaw, captureMs);
      const rawPitch = this.gazePitch.filter(bino.pitch, captureMs);
      this.recordCheck(captureMs, true, rawYaw, rawPitch, hYaw, hPitch);
      // Corrected by the gain a guided check measured on this camera and face (1 if none).
      const eyeYaw = rawYaw * this.eyeGain.yaw;
      const eyePitch = rawPitch * this.eyeGain.pitch;
      const { yaw, pitch } = combineGaze({ yaw: hYaw, pitch: hPitch }, { yaw: eyeYaw, pitch: eyePitch });
      const jitter = Math.min(1, (this.irisL.jitterSum / Math.max(1, this.irisL.n) + this.irisR.jitterSum / Math.max(1, this.irisR.n)) * 2);
      const ready = this.neutralL.ready || this.neutralR.ready;
      // Until each person's own neutral eye position is known, the eye share is less certain.
      const conf = gazeConfidence(quality, (oL + oR) / 2, jitter) * bino.factor * (ready ? 1 : 0.6);
      let sx: number | null = null, sy: number | null = null;
      if (this.calibration) {
        const p = applyCalibration(this.calibration, yaw, pitch);
        sx = p.x;
        sy = p.y;
      }
      if (this.calibrating && captureMs - this.calibrating.from > 800) {
        this.calSamples.push({ yaw, pitch, sx: this.calibrating.sx, sy: this.calibrating.sy });
      }
      const change = this.gaze.update(
        { kind: "measured", yaw, pitch, confidence: conf, screen: sx !== null && sy !== null ? [sx, sy] : null, eyeYaw, eyePitch, headYaw: hYaw, headPitch: hPitch },
        captureMs,
      );
      if (change) this.cb.onGaze(change);
      this.gazes.push({ yaw, pitch, conf, region: this.gaze.direction, sx, sy, eyeYaw, eyePitch });
      this.ov.gaze_confidence = round(conf, 2);
      this.ov.gaze = {
        direction: this.gaze.direction,
        since_ms: Math.min(3_600_000, Math.round(this.gaze.heldMs(captureMs))),
        yaw: round(clamp(yaw, -180, 180), 1),
        pitch: round(clamp(pitch, -180, 180), 1),
        confidence: round(clamp(conf, 0, 1), 2),
        screen: sx !== null && sy !== null ? [round(clamp(sx, -1, 2)), round(clamp(sy, -1, 2))] : null,
        calibration_error: this.calibration ? round(clamp(this.calibration.error, 0, 1)) : null,
        available: true, unavailable_reason: null,
        eye_yaw: round(clamp(eyeYaw, -180, 180), 1), eye_pitch: round(clamp(eyePitch, -180, 180), 1),
        ...headOv, eyes_used: bino.used, disagreement: bino.disagreement,
      };
    }
    // Per-eye drawing directions: each eye's rotation within the head, turned with the
    // head's roll so it is drawn in the head's frame on the image.
    const roll = rad(head.roll);
    const eyeVec = (e: { yaw: number; pitch: number } | null): [number, number] | null => {
      if (!e) return null;
      const vx = Math.sin(rad(e.yaw)), vy = Math.sin(rad(e.pitch));
      return [round(clamp(vx * Math.cos(roll) + vy * Math.sin(roll))), round(clamp(vx * Math.sin(roll) - vy * Math.cos(roll)))];
    };
    const irisPts = (idx: number[]) => (closed ? [] : idx.map((i) => pt(lm[i])));
    this.ov.left_eye = { contour: contour(L_CONTOUR), iris: irisPts(L_IRIS), gaze: eyeVec(eyeGaze.left), open: !closed };
    this.ov.right_eye = { contour: contour(R_CONTOUR), iris: irisPts(R_IRIS), gaze: eyeVec(eyeGaze.right), open: !closed };
    return true;
  }

  private eyeLost(reason: string, captureMs: number) {
    this.eyeAcc.reasons.set(reason, (this.eyeAcc.reasons.get(reason) ?? 0) + 1);
    // The eyes were not observed: an unfinished blink can't be timed.
    this.blink.forget();
    this.ov.eyes_state = "lost";
    this.ov.eyes_reason = reason;
    this.ov.left_eye = this.ov.right_eye = null;
    if (reason === "no face in view") this.ov.face_box = null;
    this.ov.gaze_confidence = 0;
    const change = this.gaze.update({ kind: "lost", reason }, captureMs);
    if (change) this.cb.onGaze(change);
    this.ov.gaze = {
      direction: this.gaze.direction,
      since_ms: Math.min(3_600_000, Math.round(this.gaze.heldMs(captureMs))),
      yaw: null,
      pitch: null,
      confidence: 0,
      screen: null,
      calibration_error: this.calibration ? round(clamp(this.calibration.error, 0, 1)) : null,
    };
  }

  private lightCtx(): OffscreenCanvasRenderingContext2D | null {
    this.light ??= new OffscreenCanvas(32, 16);
    return this.light.getContext("2d", { willReadFrequently: true });
  }

  /** Mean brightness and share of saturated pixels around the eyes (glasses glare). */
  private measureEyeLight(img: FrameImage, w: number, h: number, boxes: Box[]): { luma: number; glare: number } | null {
    const ctx = this.lightCtx();
    if (!ctx) return null;
    let sum = 0, bright = 0, n = 0;
    for (const b of boxes) {
      const padX = (b.x1 - b.x0) * 0.2, padY = (b.y1 - b.y0) * 0.6;
      const sx = Math.max(0, (b.x0 - padX) * w), sy = Math.max(0, (b.y0 - padY) * h);
      const sw = Math.min(w - sx, (b.x1 - b.x0 + 2 * padX) * w);
      const sh = Math.min(h - sy, (b.y1 - b.y0 + 2 * padY) * h);
      if (sw < 2 || sh < 2) continue;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, 32, 16);
      const d = ctx.getImageData(0, 0, 32, 16).data;
      for (let i = 0; i < d.length; i += 4) {
        const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        sum += y;
        if (y > 245) bright += 1;
        n += 1;
      }
    }
    return n ? { luma: sum / n, glare: bright / n } : null;
  }

  /** Mean brightness of the whole frame (for "too dark to track"). */
  private measureLuma(img: FrameImage, w: number, h: number): number | null {
    const ctx = this.lightCtx();
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h, 0, 0, 32, 16);
    const d = ctx.getImageData(0, 0, 32, 16).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    return sum / (32 * 16);
  }

  // ---------------------------------------------------------------- guided gaze check

  private recordCheck(captureMs: number, available: boolean, eyeYaw: number | null, eyePitch: number | null, headYaw: number, headPitch: number) {
    if (!this.check || this.checkSamples.length > 20_000) return;
    this.checkSamples.push({ step: this.check.step, t: Math.max(0, captureMs - this.check.from), available, eyeYaw, eyePitch, headYaw, headPitch });
  }

  /** The candidate is now following this step (null between steps). */
  checkStep(id: string | null) {
    if (id === null) {
      this.check = null;
      return;
    }
    if (!this.check && !this.checkSamples.length) {
      // Eye-only steps move the eyes away from their usual position on purpose: keep the
      // neutral position from following them.
      this.neutralL.frozen = this.neutralR.frozen = true;
    }
    this.check = { step: id, from: this.lastCapture >= 0 ? this.lastCapture : 0 };
  }

  /** Score the check and apply the eye gain it found. A changed gain changes the angles a
   * calibration was fitted on, so an existing calibration is dropped (calibrate again). */
  finishCheck(): { result: GazeCheckResult; calibrationCleared: boolean } {
    const result = scoreCheck(this.checkSamples);
    this.check = null;
    this.checkSamples = [];
    const gain = { yaw: result.gain_yaw ?? 1, pitch: result.gain_pitch ?? 1 };
    const changed = Math.abs(gain.yaw - this.eyeGain.yaw) > 0.02 || Math.abs(gain.pitch - this.eyeGain.pitch) > 0.02;
    this.eyeGain = gain;
    const calibrationCleared = changed && this.calibration !== null;
    if (calibrationCleared) this.calibration = null;
    this.neutralL.frozen = this.neutralR.frozen = this.calibration !== null;
    return { result, calibrationCleared };
  }

  cancelCheck() {
    this.check = null;
    this.checkSamples = [];
    this.neutralL.frozen = this.neutralR.frozen = this.calibration !== null;
  }

  // ---------------------------------------------------------------- calibration

  /** Begin collecting gaze for a target the candidate is looking at (0..1 screen coords). */
  calibrationTarget(sx: number, sy: number) {
    // From the next frame on (capture clock): the 800 ms settling time counts from there.
    this.calibrating = { sx, sy, from: this.lastCapture >= 0 ? this.lastCapture : 0 };
    // Calibration is fitted on angles relative to the current neutral: keep it fixed.
    this.neutralL.frozen = this.neutralR.frozen = true;
  }

  /** Fit the calibration. Returns it (and keeps it) if it is good enough. */
  finishCalibration(screenAspect: number): Calibration | null {
    const fit = fitCalibration(this.calSamples, screenAspect);
    this.calibrating = null;
    this.calSamples = [];
    if (!fit || fit.error > CALIBRATION_MAX_ERROR) {
      this.neutralL.frozen = this.neutralR.frozen = this.calibration !== null;
      return null;
    }
    this.calibration = fit;
    this.cb.onTracking({ tracker: "eyes", state: "calibrated", reason: `mean error ${Math.round(fit.error * 100)}% of screen width` });
    return fit;
  }

  cancelCalibration() {
    this.calibrating = null;
    this.calSamples = [];
    this.neutralL.frozen = this.neutralR.frozen = this.calibration !== null;
  }

  get calibrated() {
    return this.calibration !== null;
  }

  // ---------------------------------------------------------------- pose and hands

  private poseStep(img: FrameImage, captureMs: number, w: number, h: number) {
    if (!this.pose) return;
    const aspect = h / w;
    const r = this.pose.detectForVideo(img, this.ts("pose", captureMs));
    this.poseFrames += 1;
    const lm = r.landmarks[0];
    this.poseAt = captureMs;
    this.ov.pose = lm ? POSE_POINTS.map((i) => [...pt(lm[i]), round(clamp(lm[i].visibility ?? 0, 0, 1), 2)] as [number, number, number]) : [];
    if (lm && lm[11].visibility > 0.5 && lm[12].visibility > 0.5) {
      this.bodySeen += 1;
      const l = lm[11], rt = lm[12];
      this.shoulders.push({
        tilt: deg(Math.atan2((l.y - rt.y) * aspect, l.x - rt.x)),
        cx: ((l.x + rt.x) / 2) * 2 - 1,
        scale: Math.abs(l.x - rt.x),
      });
      this.lastHipY = lm[23].visibility > 0.4 && lm[24].visibility > 0.4 ? (lm[23].y + lm[24].y) / 2 : null;
    }
  }

  private handsStep(img: FrameImage, captureMs: number, w: number, h: number) {
    if (!this.hands) return;
    const aspect = h / w;
    const r = this.hands.detectForVideo(img, this.ts("hands", captureMs));
    this.left.frames += 1;
    this.right.frames += 1;
    this.handsAt = captureMs;
    this.ov.hands = r.landmarks.slice(0, 2).map((lm) => lm.slice(0, 21).map(pt));
    r.landmarks.forEach((lm, i) => {
      const side = r.handedness[i]?.[0]?.categoryName;
      const track = side === "Left" ? this.left : side === "Right" ? this.right : null;
      if (!track) return;
      const wr = lm[0];
      track.seen += 1;
      if (track.last) {
        const dt = (captureMs - track.last.t) / 1000;
        if (dt > 0 && dt < 0.5) {
          const speed = Math.hypot(wr.x - track.last.x, (wr.y - track.last.y) * aspect) / dt;
          track.speedSum += speed;
          if (!track.fast && speed > 0.6) track.gestures += 1;
          track.fast = speed > 0.6 ? true : speed < 0.3 ? false : track.fast;
        }
      }
      track.last = { x: wr.x, y: wr.y, t: captureMs };
      if (captureMs - track.lastPathT > 125 && track.path.length < 8) {
        track.path.push([round(clamp(wr.x, 0, 1)), round(clamp(wr.y, 0, 1))]);
        track.lastPathT = captureMs;
      }
      track.regions[this.handRegion(wr.x, wr.y)] += 1;
    });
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
    const top = (Object.entries(t.regions) as [HandRegion, number][]).sort((a, b) => b[1] - a[1])[0];
    return {
      visible: round(t.seen / t.frames),
      activity: round(clamp(t.seen ? t.speedSum / t.seen : 0, 0, 1)),
      gestures: Math.min(30, t.gestures),
      path: t.path,
      region: t.seen === 0 ? "out" : top[0],
    };
  }

  // ---------------------------------------------------------------- outputs

  /** What each model runs on, its target and the rate it actually achieved. */
  pipelines(nowMs: number): PipelineInfo[] {
    const info = (name: PipelineInfo["name"], key: ModelKey): PipelineInfo => ({
      name,
      state: this.state[key],
      runs_on: this.runsOn[key],
      target_fps: 30,
      measured_fps: this.state[key] === "ok" ? round(this.sched.rate(key, nowMs), 1) : null,
      ms_per_frame: this.state[key] === "ok" ? round(this.sched.msPerFrame(key), 1) : null,
    });
    return [info("face", "face"), info("eyes", "face"), info("hands", "hands"), info("pose", "pose")];
  }

  private rates(): VisionRates {
    const w = this.win;
    const per = (n: number, ms: number) => (n ? round(Math.min(5000, ms / n), 1) : 0);
    return {
      camera: Math.min(240, w.camera),
      face: Math.min(240, w.face),
      hands: Math.min(240, w.hands),
      pose: Math.min(240, w.pose),
      face_ms: per(w.face, w.faceMs),
      hands_ms: per(w.hands, w.handsMs),
      pose_ms: per(w.pose, w.poseMs),
      latency_ms: per(w.face, w.latency),
      skipped: Math.min(240, w.skipped),
    };
  }

  private eyesSample(nowCapture: number): Eyes | null {
    if (!this.face) return null;
    const frames = this.faceFrames;
    const acc = this.eyeAcc;
    const tracked = frames ? acc.tracked / frames : 0;
    const topReason = [...acc.reasons.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const eye = (side: "left" | "right"): EyeMeasure | null => {
      const e = this.perEye[side];
      if (!e.tracked) return null;
      const sm = side === "left" ? this.irisL : this.irisR;
      return {
        tracked: round(clamp(e.tracked / Math.max(1, frames), 0, 1)),
        openness: round(clamp(mean(e.open), 0, 1)),
        aperture: round(clamp(mean(e.ear), 0, 1)),
        iris_x: round(clamp(mean(e.ix))),
        iris_y: round(clamp(mean(e.iy))),
        iris_px: round(clamp(mean(e.px), 0, 400), 1),
        jitter: round(sm.takeJitter()),
        yaw: e.yaw.length ? round(clamp(mean(e.yaw), -180, 180), 1) : null,
        pitch: e.pitch.length ? round(clamp(mean(e.pitch), -180, 180), 1) : null,
      };
    };
    const gs = this.gazes;
    const conf = mean(gs.map((g) => g.conf));
    const withScreen = gs.filter((g) => g.sx !== null && g.sy !== null);
    const closedNow = this.blink.closedFor(nowCapture);
    // Resolution from the measured gaps between processed frames, not from a target rate.
    const gap = median(this.win.intervals);
    return {
      state: tracked >= 0.5 ? "ok" : "lost",
      loss_reason: tracked >= 0.5 ? null : topReason,
      fps: Math.min(120, frames),
      resolution_ms: gap ? Math.min(1000, Math.round(gap)) : frames ? Math.min(1000, Math.round(1000 / frames)) : 1000,
      left: eye("left"),
      right: eye("right"),
      blinks: Math.min(30, acc.blinks),
      blink_ms: acc.blinkMs.slice(0, 30),
      closed_ms: Math.min(1000, Math.max(acc.closedMs, closedNow >= 500 ? closedNow : 0)),
      gaze_yaw: gs.length ? round(mean(gs.map((g) => g.yaw)), 1) : null,
      gaze_pitch: gs.length ? round(mean(gs.map((g) => g.pitch)), 1) : null,
      eye_yaw: gs.length ? round(clamp(mean(gs.map((g) => g.eyeYaw)), -180, 180), 1) : null,
      eye_pitch: gs.length ? round(clamp(mean(gs.map((g) => g.eyePitch)), -180, 180), 1) : null,
      gaze_unavailable_ms: Math.min(1000, Math.round(acc.unavailableMs)),
      gaze_confidence: round(clamp(conf, 0, 1)),
      dwell_ms: Math.max(0, Math.min(3_600_000, Math.round(this.gaze.heldMs(nowCapture)))),
      calibrated: this.calibration !== null,
      screen_x: withScreen.length ? round(clamp(mean(withScreen.map((g) => g.sx as number)), -1, 2)) : null,
      screen_y: withScreen.length ? round(clamp(mean(withScreen.map((g) => g.sy as number)), -1, 2)) : null,
      calibration_error: this.calibration ? round(this.calibration.error) : null,
      glare: round(clamp(mean(acc.glare), 0, 1)),
      eye_luma: round(clamp(mean(acc.luma), 0, 255), 1),
    };
  }

  /** Close the one-second window: send the summary and reset the counters. */
  flush() {
    if (this.paused) return this.resetWindow();
    const light = this.luma;
    const wasLow = this.lowLight;
    this.lowLight = light !== null && light < LOW_LIGHT;
    if (this.lowLight !== wasLow && this.face) {
      this.cb.onTracking(
        this.lowLight ? { tracker: "face", state: "unavailable", reason: "low light" } : { tracker: "face", state: "resumed" },
      );
    }
    const faceState: TrackerState = this.face ? (this.lowLight && this.faceSeen === 0 ? "unavailable" : "ok") : this.state.face;
    const hs = this.heads;
    const gs = this.gazes;
    const head = hs.length
      ? { yaw: round(mean(hs.map((f) => f.yaw)), 1), pitch: round(mean(hs.map((f) => f.pitch)), 1), roll: round(mean(hs.map((f) => f.roll)), 1) }
      : null;
    const conf = mean(gs.map((g) => g.conf));
    const yaw = mean(gs.map((g) => g.yaw)), pitch = mean(gs.map((g) => g.pitch));
    const eyes = this.eyesSample(this.lastCapture);
    const gaze = gs.length
      ? {
          region: conf >= 0.3 ? this.gaze.direction : ("unknown" as const),
          x: round(clamp(yaw / 40)),
          y: round(clamp(pitch / 30)),
          confidence: round(clamp(conf, 0, 1)),
          on_screen: round(gs.filter((g) => g.region === "center").length / gs.length),
          transitions: Math.min(60, this.gaze.changes - this.changesAtWindowStart),
          blinks: Math.min(20, eyes?.blinks ?? 0),
        }
      : null;
    const sh = this.shoulders;
    const sample: VisualSample = {
      fps: Math.min(120, this.faceFrames || this.poseFrames || this.left.frames),
      trackers: {
        face: faceState,
        hands: this.state.hands,
        pose: this.state.pose,
        reason: faceState === "unavailable" ? "low light" : this.reason,
      },
      face_visible: this.faceFrames ? round(this.faceSeen / this.faceFrames) : 0,
      faces: Math.min(6, this.maxFaces),
      objects: Math.min(8, this.objectsSeen),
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
      eyes: eyes && this.faceFrames ? eyes : null,
      rates: this.rates(),
    };
    if (this.faceFrames || this.poseFrames || this.left.frames || this.win.camera) this.cb.onSample(sample);
    this.resetWindow();
  }

  /** Reset the one-second window (continuity state such as gaze region is kept). */
  private resetWindow() {
    this.faceFrames = this.faceSeen = this.maxFaces = this.qualitySum = this.poseFrames = this.bodySeen = 0;
    this.heads = [];
    this.gazes = [];
    this.shoulders = [];
    this.changesAtWindowStart = this.gaze.changes;
    this.eyeAcc = { tracked: 0, reasons: new Map(), blinks: 0, blinkMs: [], closedMs: 0, unavailableMs: 0, luma: [], glare: [] };
    for (const e of Object.values(this.perEye)) Object.assign(e, { tracked: 0, open: [], ear: [], ix: [], iy: [], px: [], yaw: [], pitch: [] });
    this.win = { camera: 0, skipped: 0, face: 0, hands: 0, pose: 0, faceMs: 0, handsMs: 0, poseMs: 0, latency: 0, intervals: [] };
    for (const t of [this.left, this.right]) {
      Object.assign(t, { frames: 0, seen: 0, speedSum: 0, gestures: 0, path: [], regions: { face: 0, torso: 0, low: 0, out: 0 } });
    }
  }

  close() {
    this.face?.close();
    this.people?.close();
    this.objects?.close();
    this.hands?.close();
    this.pose?.close();
    this.objects = null;
    this.face = this.people = this.hands = this.pose = null;
  }
}
