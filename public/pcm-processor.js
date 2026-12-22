// AudioWorkletProcessor that downsamples browser microphone audio to 16kHz 16-bit PCM mono
class Pcm16Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.buffer = [];
    this.chunkSamples = 1600; // 100ms at 16kHz
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;

    const channel = input[0];
    const ratio = sampleRate / this.targetRate;

    // Simple linear-interpolation resampling to 16kHz
    const outLength = Math.floor(channel.length / ratio);
    let sumSq = 0;

    for (let i = 0; i < outLength; i++) {
      const srcIdx = i * ratio;
      const idx0 = Math.floor(srcIdx);
      const idx1 = Math.min(idx0 + 1, channel.length - 1);
      const frac = srcIdx - idx0;
      const sample = channel[idx0] * (1 - frac) + channel[idx1] * frac;
      sumSq += sample * sample;

      const clamped = Math.max(-1, Math.min(1, sample));
      const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      this.buffer.push(int16);
    }

    if (this.buffer.length >= this.chunkSamples) {
      const pcm = new Int16Array(this.buffer.splice(0, this.chunkSamples));
      const rms = outLength > 0 ? Math.sqrt(sumSq / outLength) : 0;
      this.port.postMessage({ pcm: pcm.buffer, rms }, [pcm.buffer]);
    }

    return true;
  }
}

registerProcessor('pcm16-processor', Pcm16Processor);
