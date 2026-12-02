FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Rewrites are resolved at build time, so the API origin is a build argument.
ARG CANDOR_API_ORIGIN=http://api:8000
ENV CANDOR_API_ORIGIN=$CANDOR_API_ORIGIN
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
RUN useradd --create-home --uid 10001 candor
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/next.config.ts ./next.config.ts
USER candor
EXPOSE 3000
CMD ["npx", "next", "start", "-p", "3000"]
