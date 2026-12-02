// Captures every input channel unmixed (no echo cancellation or downmix upstream) and
// forwards fixed-size blocks to the sound-direction worker over a dedicated MessagePort,
// so the audio never passes through the page's main thread. Runs on the audio thread.
class MultichannelCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.size = (options.processorOptions && options.processorOptions.frame) || 2048;
    this.channels = (options.processorOptions && options.processorOptions.channels) || 1;
    this.buf = null;
    this.n = 0;
    this.out = null;
    this.port.onmessage = (e) => {
      if (e.data && e.data.port) this.out = e.data.port;
    };
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || !this.out) return true;
    const ch = Math.min(this.channels, input.length);
    if (!this.buf) this.buf = new Float32Array(this.size * ch);
    const len = input[0].length;
    let i = 0;
    while (i < len) {
      const take = Math.min(len - i, this.size - this.n);
      for (let c = 0; c < ch; c++) this.buf.set(input[c].subarray(i, i + take), c * this.size + this.n);
      this.n += take;
      i += take;
      if (this.n === this.size) {
        this.out.postMessage({ channels: ch, size: this.size, data: this.buf }, [this.buf.buffer]);
        this.buf = new Float32Array(this.size * ch);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor("multichannel-capture", MultichannelCapture);
