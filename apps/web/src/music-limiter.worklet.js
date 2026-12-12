// Use a single gain envelope for the entire channel layout. Look ahead
// within the current render quantum, without adding latency at track changes.
class MusicPeakLimiter extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.scale = processorOptions.scale;
    this.gain = this.scale;
    this.release = Math.exp(-1 / (0.05 * sampleRate));
  }

  process(inputs, outputs) {
    const input = inputs[0], output = outputs[0];
    if (!input.length) return true;
    const length = input[0].length;
    let peak = 0;
    for (let channel = 0; channel < input.length; channel++) {
      const samples = input[channel];
      for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(samples[i]));
    }
    const ceiling = Math.min(this.scale, 0.98 / peak);
    let gain = Math.min(this.gain, ceiling);
    for (let i = 0; i < length; i++) {
      gain = ceiling + (gain - ceiling) * this.release;
      for (let channel = 0; channel < output.length; channel++) {
        output[channel][i] = input[channel][i] * gain;
      }
    }
    this.gain = gain;
    return true;
  }
}

registerProcessor('music-peak-limiter', MusicPeakLimiter);
