import type { NextConfig } from "next";

// The browser only ever talks to this origin; /api is proxied to FastAPI so session
// cookies stay first-party and no CORS policy is needed.
const apiOrigin = process.env.CANDOR_API_ORIGIN ?? "http://127.0.0.1:8000";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Frame-Options", value: "DENY" },
  // Camera and microphone may only be requested by this origin, never by embeds.
  {
    key: "Permissions-Policy",
    value: "camera=(self), microphone=(self), display-capture=(self), geolocation=()",
  },
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
  },
];

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  poweredByHeader: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiOrigin}/api/:path*` }];
  },
  async headers() {
    // Long enough to load a model once per exam; short enough that an update to it and to
    // the matching code never disagree for long.
    const keepAnHour = [{ key: "Cache-Control", value: "public, max-age=3600" }];
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/models/:path*", headers: keepAnHour },
      { source: "/mediapipe/:path*", headers: keepAnHour },
    ];
  },
};

export default nextConfig;
