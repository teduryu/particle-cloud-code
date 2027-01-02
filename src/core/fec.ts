/**
 * Soft-decision error correction: rate-1/3, constraint-length-9 convolutional code with a zero tail.
 *
 * The transmitter sends coded bits in an order in which ANY contiguous stretch is a good punctured
 * code. The receiver adds up whatever it has seen, from any starting point, and a message decodes as
 * soon as the collected evidence is sufficient. There is no block to wait for and none to miss.
 */

const STATES = 256;
const GENERATORS = [0o557, 0o663, 0o711] as const;
export const TAIL_BITS = 8;
export const CODE_RATE_INV = 3;

/** OUTPUTS[(state * 2 + bit) * 3 + g] = +1 / -1 */
const OUTPUTS = new Int8Array(STATES * 2 * 3);
for (let s = 0; s < STATES; s++) {
  for (let bit = 0; bit < 2; bit++) {
    const reg = (bit << 8) | s;
    for (let g = 0; g < 3; g++) {
      let v = reg & GENERATORS[g];
      let parity = 0;
      while (v) {
        parity ^= v & 1;
        v >>= 1;
      }
      OUTPUTS[(s * 2 + bit) * 3 + g] = parity ? 1 : -1;
    }
  }
}

/** Number of trellis steps for a frame of `bytes` bytes. */
export function trellisSteps(bytes: number): number {
  return bytes * 8 + TAIL_BITS;
}

/** Encode into 3 * trellisSteps symbols of +1 / -1, indexed 3 * step + generator. */
export function convEncode(data: Uint8Array): Int8Array {
  const steps = trellisSteps(data.length);
  const out = new Int8Array(steps * 3);
  let state = 0;
  for (let i = 0; i < steps; i++) {
    const bit = i < data.length * 8 ? (data[i >> 3] >> (7 - (i & 7))) & 1 : 0;
    const o = (state * 2 + bit) * 3;
    out[3 * i] = OUTPUTS[o];
    out[3 * i + 1] = OUTPUTS[o + 1];
    out[3 * i + 2] = OUTPUTS[o + 2];
    state = ((bit << 8) | state) >> 1;
  }
  return out;
}

const metricA = new Float32Array(STATES);
const metricB = new Float32Array(STATES);
let survivors = new Uint8Array(0);

/**
 * Maximum-likelihood decode. `llr[3 * step + g]` is the summed evidence for symbol +1 (0 = unseen).
 */
export function viterbiDecode(llr: Float32Array, bytes: number): Uint8Array {
  const steps = trellisSteps(bytes);
  const dataSteps = bytes * 8;
  if (survivors.length < steps * STATES) survivors = new Uint8Array(steps * STATES);
  let cur = metricA;
  let next = metricB;
  cur.fill(-1e9);
  cur[0] = 0;

  // next state n = (bit << 7) | (s >> 1); its two predecessors are s = 2 * (n & 127) + {0, 1}
  for (let i = 0; i < steps; i++) {
    const l0 = llr[3 * i];
    const l1 = llr[3 * i + 1];
    const l2 = llr[3 * i + 2];
    const row = i * STATES;
    for (let n = 0; n < STATES; n++) {
      const bit = n >> 7;
      if (bit && i >= dataSteps) {
        next[n] = -1e9;
        continue;
      }
      const s0 = (n & 127) << 1;
      const o0 = (s0 * 2 + bit) * 3;
      const o1 = o0 + 6;
      const m0 = cur[s0] + OUTPUTS[o0] * l0 + OUTPUTS[o0 + 1] * l1 + OUTPUTS[o0 + 2] * l2;
      const m1 = cur[s0 + 1] + OUTPUTS[o1] * l0 + OUTPUTS[o1 + 1] * l1 + OUTPUTS[o1 + 2] * l2;
      if (m1 > m0) {
        next[n] = m1;
        survivors[row + n] = 1;
      } else {
        next[n] = m0;
        survivors[row + n] = 0;
      }
    }
    const swap = cur;
    cur = next;
    next = swap;
  }

  const out = new Uint8Array(bytes);
  let state = 0;
  for (let i = steps - 1; i >= 0; i--) {
    if (i < dataSteps && state >> 7) out[i >> 3] |= 1 << (7 - (i & 7));
    state = ((state & 127) << 1) | survivors[i * STATES + state];
  }
  return out;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

const strideCache = new Map<number, number>();

/**
 * Coded-symbol index sent at stream position `pos`. Successive positions jump by the golden ratio
 * through the trellis, and each full sweep uses another generator, so any stretch of the stream
 * covers the whole frame evenly.
 */
export function streamOrder(pos: number, steps: number): number {
  let stride = strideCache.get(steps);
  if (stride === undefined) {
    stride = Math.round(steps * 0.618);
    while (gcd(stride, steps) !== 1) stride++;
    strideCache.set(steps, stride);
  }
  const p = pos % (steps * 3);
  const step = ((p % steps) * stride) % steps;
  const g = (Math.floor(p / steps) + step) % 3;
  return 3 * step + g;
}
