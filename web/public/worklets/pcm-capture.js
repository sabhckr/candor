// Captures microphone audio, downsamples to 16 kHz mono and posts 20 ms frames
// (Int16 PCM plus RMS and peak in dBFS) to the main thread. Runs on the audio thread.
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.frame = new Int16Array(320);
    this.n = 0;
    this.sumSq = 0;
    this.peak = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const s = ch[i];
      this.sumSq += s * s;
      const a = Math.abs(s);
      if (a > this.peak) this.peak = a;
    }
    // Simple decimation with averaging across each source span.
    while (this.pos < ch.length) {
      const start = Math.floor(this.pos);
      const end = Math.min(ch.length, Math.floor(this.pos + this.ratio));
      let acc = 0;
      for (let j = start; j < end; j++) acc += ch[j];
      const v = end > start ? acc / (end - start) : ch[start] || 0;
      this.frame[this.n++] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      this.pos += this.ratio;
      if (this.n === this.frame.length) {
        const rms = Math.sqrt(this.sumSq / (this.frame.length * this.ratio));
        this.port.postMessage(
          { pcm: this.frame.buffer, rms_db: 20 * Math.log10(rms + 1e-9), peak_db: 20 * Math.log10(this.peak + 1e-9) },
          [this.frame.buffer],
        );
        this.frame = new Int16Array(320);
        this.n = 0;
        this.sumSq = 0;
        this.peak = 0;
      }
    }
    this.pos -= ch.length;
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);
