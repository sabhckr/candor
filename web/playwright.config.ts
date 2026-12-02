import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests run against a live stack (API + web) with the sample organisation
 * seeded (`python -m app.devseed`). See docs/TESTING.md.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  fullyParallel: false,
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3100",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // Uses the locally installed Google Chrome; set E2E_CHANNEL="" to use Playwright's
        // bundled Chromium instead (after `npx playwright install chromium`).
        channel: process.env.E2E_CHANNEL ?? "chrome",
        // Chromium's synthetic camera/microphone: a moving test pattern and a beep.
        // This exercises the real getUserMedia/canvas/WebAudio code paths.
        launchOptions: {
          args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
        },
        permissions: ["camera", "microphone"],
      },
    },
  ],
});
