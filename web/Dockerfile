# syntax=docker/dockerfile:1
FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# MediaPipe models, as in scripts/fetch-vision-assets.sh: the app serves them itself, so
# candidate browsers never contact a third party. Without them face measurements stay empty.
FROM node:22-slim AS vision
WORKDIR /models
ADD https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task ./
ADD https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task ./
ADD https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task ./
RUN chmod 644 ./*

FROM node:22-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
COPY --from=vision /models ./public/models
RUN mkdir -p public/mediapipe && cp node_modules/@mediapipe/tasks-vision/wasm/* public/mediapipe/
# Rewrites are resolved at build time, so the API's address is a build argument. It is
# "http://api:8000" in Compose and in Kubernetes, so one image runs in both.
ARG CANDOR_API_ORIGIN=http://api:8000
ENV CANDOR_API_ORIGIN=$CANDOR_API_ORIGIN
RUN npm run build

# Types, lint and unit tests: docker build --target test web
FROM build AS test
RUN npm run typecheck && npm run lint && npm test

FROM build AS trimmed
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:22-slim
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
ARG CANDOR_API_ORIGIN=http://api:8000
ENV CANDOR_API_ORIGIN=$CANDOR_API_ORIGIN
WORKDIR /app
# The package managers are not needed to run the site, and their own dependencies are where
# most of the base image's known vulnerabilities are.
RUN useradd --create-home --uid 10001 candor \
    && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn*
COPY --from=trimmed --chown=10001:10001 /app/.next ./.next
COPY --from=trimmed /app/public ./public
COPY --from=trimmed /app/package.json /app/next.config.ts ./
COPY --from=trimmed /app/node_modules ./node_modules
USER 10001:10001
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Not through npx: next itself must receive the stop signal to finish open requests.
CMD ["node_modules/.bin/next", "start", "-p", "3000"]
