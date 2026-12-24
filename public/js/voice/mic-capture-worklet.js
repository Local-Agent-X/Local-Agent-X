// AudioWorkletProcessor — captures mic PCM at 16kHz mono, ships Int16
// frames (30ms each) to the main thread via postMessage.
//
// The AudioContext's render quantum is 128 samples. We accumulate until we
// have 480 samples (30ms @ 16kHz) then emit. Frames are transferred via
// Transferable so there's zero copy overhead.
//
// The context runs at the sound device's own rate (44.1, 48, 24kHz, …) and the
// server takes every frame as 16kHz, so the audio is resampled on the way out.
// 16000/rate reduces to a whole fraction up/down; an output sample is due every
// `down` steps of 1/up input sample. Counting those steps in integers, across
// blocks, keeps the output at exactly 16kHz however long the mic is open.
//
// Each output sample is one windowed-sinc low-pass over the recent input, which
// removes what 16kHz cannot carry (flat to about 6.4kHz, -40dB or better from
// 8kHz) before it can fold into the speech band. Cost: 96 multiply-adds per
// output sample at 48kHz (1.5M/s), 192 at 96kHz; the delay is 1ms. A device
// slower than 16kHz is raised to 16kHz the same way, with nothing above its
// own band; a 16kHz device's samples pass through untouched.

const OUTPUT_RATE = 16000;
const ZERO_CROSSINGS = 16; // kernel half-width, in samples of the slower rate
const CUTOFF = 0.45;       // cycles per sample of the slower rate (0.5 = Nyquist)

function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}

/** The low-pass for each of the `up` positions an output sample can take
 *  between two input samples: up × taps coefficients, newest input first. */
function lowPassKernels(rate, up, taps) {
  const half = taps / 2;
  const cutoff = CUTOFF * Math.min(1, OUTPUT_RATE / rate);
  const kernels = new Float32Array(up * taps);
  const kernel = new Float64Array(taps);
  for (let phase = 0; phase < up; phase++) {
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const x = k + phase / up - half;
      const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
      kernel[k] = sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / half));
      sum += kernel[k];
    }
    // Unity gain at every position, so the level does not ripple between them.
    for (let k = 0; k < taps; k++) kernels[phase * taps + k] = kernel[k] / sum;
  }
  return kernels;
}

class MicCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetFrameSize = 480; // 30ms @ 16kHz
    this.buffer = new Int16Array(this.targetFrameSize);
    this.bufferFill = 0;
    this.enabled = false;

    // sampleRate is a global in AudioWorkletGlobalScope — the context's rate.
    const rate = Math.round(sampleRate);
    const divisor = gcd(rate, OUTPUT_RATE);
    this.passThrough = rate === OUTPUT_RATE;
    this.up = OUTPUT_RATE / divisor;
    this.down = rate / divisor;
    this.taps = 2 * Math.ceil(ZERO_CROSSINGS * Math.max(1, rate / OUTPUT_RATE));
    this.kernels = this.passThrough ? null : lowPassKernels(rate, this.up, this.taps);
    // The last `taps` inputs, written twice so they are always readable as one run.
    this.history = new Float32Array(this.taps * 2);
    this.newest = 0;
    this.nextOutput = 0; // steps of 1/up input sample until the next output is due

    this.port.onmessage = (e) => {
      if (e.data && e.data.cmd === "start") this.enabled = true;
      else if (e.data && e.data.cmd === "stop") this.enabled = false;
    };
  }

  /** Take one input sample; emit every output sample due before the next one. */
  resample(sample) {
    const { taps, history, kernels } = this;
    this.newest = this.newest === 0 ? taps - 1 : this.newest - 1;
    history[this.newest] = sample;
    history[this.newest + taps] = sample;
    while (this.nextOutput < this.up) {
      const kernel = this.nextOutput * taps;
      let v = 0;
      for (let k = 0; k < taps; k++) v += kernels[kernel + k] * history[this.newest + k];
      this.emit(v);
      this.nextOutput += this.down;
    }
    this.nextOutput -= this.up;
  }

  emit(sample) {
    const v = Math.max(-1, Math.min(1, sample));
    this.buffer[this.bufferFill++] = v < 0 ? v * 0x8000 : v * 0x7fff;

    if (this.bufferFill >= this.targetFrameSize) {
      // Transfer the filled buffer to the main thread
      const out = this.buffer;
      this.port.postMessage({ type: "pcm", pcm: out.buffer }, [out.buffer]);
      // Start a fresh buffer (the previous one is now owned by the main thread)
      this.buffer = new Int16Array(this.targetFrameSize);
      this.bufferFill = 0;
    }
  }

  process(inputs) {
    if (!this.enabled) return true;
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channel = input[0];
    if (!channel) return true;

    for (let i = 0; i < channel.length; i++) {
      if (this.passThrough) this.emit(channel[i]);
      else this.resample(channel[i]);
    }
    return true;
  }
}

registerProcessor("mic-capture", MicCaptureProcessor);
