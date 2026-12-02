// Ultra-lightweight AudioWorkletProcessor: downsamples mic stream to 16kHz Mono Int16 PCM
// Posts one 4000-sample (0.25s) transferable Int16Array 4 times per second to minimize CPU & battery.
class Pcm16kProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.chunkLen = 4000; // 0.25 sec @ 16kHz
    this.outBuf = new Int16Array(this.chunkLen);
    this.outIdx = 0;
    this.acc = 0;
    this.accCount = 0;
    this.phase = 0;
    this.ratio = sampleRate / this.targetRate;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || !input[0].length) return true;
    const ch = input[0];
    const ratio = this.ratio;

    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.accCount++;
      this.phase += 1;
      if (this.phase >= ratio) {
        this.phase -= ratio;
        let v = this.acc / this.accCount;
        this.acc = 0;
        this.accCount = 0;
        if (v > 1) v = 1;
        else if (v < -1) v = -1;
        this.outBuf[this.outIdx++] = v < 0 ? (v * 32768) | 0 : (v * 32767) | 0;

        if (this.outIdx >= this.chunkLen) {
          const transfer = this.outBuf;
          this.port.postMessage(transfer, [transfer.buffer]);
          this.outBuf = new Int16Array(this.chunkLen);
          this.outIdx = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm-16k-processor', Pcm16kProcessor);
