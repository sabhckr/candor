import type { Page } from "@playwright/test";

/** A drawn face for the real face model: looking at the screen, looking down, an empty
 * room, or (as "two") two people side by side. It proves the chain works, not accuracy on
 * real people. */
const FACES: Record<string, string> = {
  screen: `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><defs><radialGradient id="s" cx=".5" cy=".42" r=".62"><stop offset="0" stop-color="#f1c7a6"/><stop offset=".65" stop-color="#dca680"/><stop offset="1" stop-color="#a86f4c"/></radialGradient><linearGradient id="n" x1="0" x2="1"><stop offset="0" stop-color="#b57a57" stop-opacity=".75"/><stop offset=".45" stop-color="#f8d8bd" stop-opacity=".9"/><stop offset="1" stop-color="#b57a57" stop-opacity=".75"/></linearGradient><filter id="b"><feGaussianBlur stdDeviation="3"/></filter></defs><rect width="640" height="360" fill="#8d9aa3"/><path d="M190 360 Q210 312 285 300 L355 300 Q430 312 450 360Z" fill="#2f4a68"/><rect x="286" y="255" width="68" height="62" fill="#c08a66"/><ellipse cx="320" cy="150" rx="98" ry="112" fill="#2c1b12"/><path d="M238 165 Q236 80 320 78 Q404 80 402 165 Q400 235 362 268 Q320 298 278 268 Q240 235 238 165Z" fill="url(#s)"/><ellipse cx="234" cy="182" rx="10" ry="22" fill="#c98f6a"/><ellipse cx="406" cy="182" rx="10" ry="22" fill="#c98f6a"/><path d="M236 140 Q250 70 320 72 Q390 70 404 140 Q380 98 320 100 Q262 98 236 140Z" fill="#2c1b12"/><ellipse cx="280" cy="168" rx="28" ry="17" fill="#b57a57" opacity=".35" filter="url(#b)"/><ellipse cx="360" cy="168" rx="28" ry="17" fill="#b57a57" opacity=".35" filter="url(#b)"/><ellipse cx="280" cy="172" rx="21" ry="11" fill="#fbf7f3" stroke="#5b3a2a" stroke-width="2"/><clipPath id="c280"><ellipse cx="280" cy="172" rx="20" ry="10"/></clipPath><g clip-path="url(#c280)"><circle cx="280" cy="167" r="9.5" fill="#4a2f1c"/><circle cx="280" cy="167" r="4.5" fill="#0c0805"/><circle cx="283" cy="164" r="2" fill="#fff"/></g><path d="M257 170 Q280 155.0 303 170" fill="none" stroke="#3b2418" stroke-width="3.5"/><path d="M256 148 Q280 136 304 147" fill="none" stroke="#3a2417" stroke-width="7" stroke-linecap="round"/><ellipse cx="360" cy="172" rx="21" ry="11" fill="#fbf7f3" stroke="#5b3a2a" stroke-width="2"/><clipPath id="c360"><ellipse cx="360" cy="172" rx="20" ry="10"/></clipPath><g clip-path="url(#c360)"><circle cx="360" cy="167" r="9.5" fill="#4a2f1c"/><circle cx="360" cy="167" r="4.5" fill="#0c0805"/><circle cx="363" cy="164" r="2" fill="#fff"/></g><path d="M337 170 Q360 155.0 383 170" fill="none" stroke="#3b2418" stroke-width="3.5"/><path d="M336 148 Q360 136 384 147" fill="none" stroke="#3a2417" stroke-width="7" stroke-linecap="round"/><path d="M312 160 L305 205 Q320 222 335 205 L328 160Z" fill="url(#n)" filter="url(#b)"/><path d="M303 209 Q309 216 315 212 M325 212 Q331 216 337 209" fill="none" stroke="#7c4a32" stroke-width="3.5" stroke-linecap="round"/><path d="M291 240 Q308 231 320 236 Q332 231 349 240 Q320 246 291 240Z" fill="#b4574f"/><path d="M291 240 Q320 246 349 240 Q320 262 291 240Z" fill="#c76a60"/><path d="M291 240 Q320 246 349 240" stroke="#6e2f2a" stroke-width="2" fill="none"/></svg>`,
  down: `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><defs><radialGradient id="s" cx=".5" cy=".42" r=".62"><stop offset="0" stop-color="#f1c7a6"/><stop offset=".65" stop-color="#dca680"/><stop offset="1" stop-color="#a86f4c"/></radialGradient><linearGradient id="n" x1="0" x2="1"><stop offset="0" stop-color="#b57a57" stop-opacity=".75"/><stop offset=".45" stop-color="#f8d8bd" stop-opacity=".9"/><stop offset="1" stop-color="#b57a57" stop-opacity=".75"/></linearGradient><filter id="b"><feGaussianBlur stdDeviation="3"/></filter></defs><rect width="640" height="360" fill="#8d9aa3"/><path d="M190 360 Q210 312 285 300 L355 300 Q430 312 450 360Z" fill="#2f4a68"/><rect x="286" y="255" width="68" height="62" fill="#c08a66"/><ellipse cx="320" cy="150" rx="98" ry="112" fill="#2c1b12"/><path d="M238 165 Q236 80 320 78 Q404 80 402 165 Q400 235 362 268 Q320 298 278 268 Q240 235 238 165Z" fill="url(#s)"/><ellipse cx="234" cy="182" rx="10" ry="22" fill="#c98f6a"/><ellipse cx="406" cy="182" rx="10" ry="22" fill="#c98f6a"/><path d="M236 140 Q250 70 320 72 Q390 70 404 140 Q380 98 320 100 Q262 98 236 140Z" fill="#2c1b12"/><g transform="translate(0 36) translate(0 170) scale(1 0.673) translate(0 -170)"><ellipse cx="280" cy="168" rx="28" ry="17" fill="#b57a57" opacity=".35" filter="url(#b)"/><ellipse cx="360" cy="168" rx="28" ry="17" fill="#b57a57" opacity=".35" filter="url(#b)"/><ellipse cx="280" cy="172" rx="21" ry="6" fill="#fbf7f3" stroke="#5b3a2a" stroke-width="2"/><clipPath id="c280"><ellipse cx="280" cy="172" rx="20" ry="5"/></clipPath><g clip-path="url(#c280)"><circle cx="280" cy="182" r="9.5" fill="#4a2f1c"/><circle cx="280" cy="182" r="4.5" fill="#0c0805"/><circle cx="283" cy="179" r="2" fill="#fff"/></g><path d="M257 170 Q280 161.5 303 170" fill="none" stroke="#3b2418" stroke-width="3.5"/><path d="M256 148 Q280 136 304 147" fill="none" stroke="#3a2417" stroke-width="7" stroke-linecap="round"/><ellipse cx="360" cy="172" rx="21" ry="6" fill="#fbf7f3" stroke="#5b3a2a" stroke-width="2"/><clipPath id="c360"><ellipse cx="360" cy="172" rx="20" ry="5"/></clipPath><g clip-path="url(#c360)"><circle cx="360" cy="182" r="9.5" fill="#4a2f1c"/><circle cx="360" cy="182" r="4.5" fill="#0c0805"/><circle cx="363" cy="179" r="2" fill="#fff"/></g><path d="M337 170 Q360 161.5 383 170" fill="none" stroke="#3b2418" stroke-width="3.5"/><path d="M336 148 Q360 136 384 147" fill="none" stroke="#3a2417" stroke-width="7" stroke-linecap="round"/><path d="M312 160 L305 205 Q320 222 335 205 L328 160Z" fill="url(#n)" filter="url(#b)"/><path d="M303 209 Q309 216 315 212 M325 212 Q331 216 337 209" fill="none" stroke="#7c4a32" stroke-width="3.5" stroke-linecap="round"/><path d="M291 240 Q308 231 320 236 Q332 231 349 240 Q320 246 291 240Z" fill="#b4574f"/><path d="M291 240 Q320 246 349 240 Q320 262 291 240Z" fill="#c76a60"/><path d="M291 240 Q320 246 349 240" stroke="#6e2f2a" stroke-width="2" fill="none"/></g></svg>`,
  empty: `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#8d9aa3"/><rect x="60" y="40" width="150" height="200" fill="#b9c3c9"/></svg>`,
};

/** The page's camera becomes a canvas showing one of the pictures, and its microphone a tone
 * that is silent until switched on. Set `window.look` and `window.sound` to change them. */
export async function drawnCamera(page: Page) {
  await page.addInitScript((faces) => {
    const w = window as unknown as { look: string; sound: (on: boolean) => void };
    w.look = "screen";
    let gain: GainNode | null = null;
    w.sound = (on) => gain?.gain.setValueAtTime(on ? 0.3 : 0, 0);
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      const s = await real(c);
      if (c?.audio) {
        for (const t of s.getAudioTracks()) { t.stop(); s.removeTrack(t); }
        const ctx = new AudioContext();
        const osc = ctx.createOscillator();
        gain = ctx.createGain();
        gain.gain.value = 0;
        const out = ctx.createMediaStreamDestination();
        osc.connect(gain).connect(out);
        osc.start();
        s.addTrack(out.stream.getAudioTracks()[0]);
      }
      if (!c?.video) return s;
      for (const t of s.getVideoTracks()) { t.stop(); s.removeTrack(t); }
      const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 360 });
      const g = canvas.getContext("2d")!;
      const img = Object.fromEntries(Object.entries(faces).map(([k, svg]) => [k, Object.assign(new Image(), { src: `data:image/svg+xml,${encodeURIComponent(svg)}` })]));
      await Promise.all(Object.values(img).map((i) => i.decode()));
      let n = 0;
      setInterval(() => {
        if (w.look === "two") {
          // Two people in front of the camera, drawn from the same face side by side.
          g.fillStyle = "#8d9aa3";
          g.fillRect(0, 0, 640, 360);
          g.drawImage(img.screen, -70, 30, 440, 248);
          g.drawImage(img.screen, 270, 30, 440, 248);
          return;
        }
        g.drawImage(img[w.look] ?? img.screen, Math.sin(n++ / 20), 0);
      }, 50);
      s.addTrack(canvas.captureStream(20).getVideoTracks()[0]);
      return s;
    };
  }, FACES);
}
