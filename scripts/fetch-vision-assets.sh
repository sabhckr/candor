#!/usr/bin/env bash
# Fetch MediaPipe models and copy its WASM runtime into web/public so the app serves
# them itself: candidate browsers never contact a third party for vision assets.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
pub="$root/web/public"
mkdir -p "$pub/models" "$pub/mediapipe"
cp "$root"/web/node_modules/@mediapipe/tasks-vision/wasm/* "$pub/mediapipe/"
base=https://storage.googleapis.com/mediapipe-models
fetch() {
  local out="$pub/models/$1" url="$2"
  [ -s "$out" ] && { echo "have $1"; return; }
  curl -fsSL --retry 3 -o "$out.part" "$url" && mv "$out.part" "$out" && echo "got $1"
}
fetch face_landmarker.task "$base/face_landmarker/face_landmarker/float16/1/face_landmarker.task"
fetch hand_landmarker.task "$base/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task"
fetch pose_landmarker_lite.task "$base/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task"
# Objects in the picture besides the candidate (a phone, a book). Lite, because it runs on
# the candidate's own computer alongside the face, hand and pose models.
fetch efficientdet_lite0.tflite "$base/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite"
