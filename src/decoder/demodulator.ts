import { DATA_ZONES, DATA_ZONE_LIST, PILOT_ZONE_LIST, TOTAL_ZONES } from '../core/zones.ts';
import { CellMap } from './orientation.ts';
import { PolarFrame, POLAR_TEXELS } from './polar.ts';

/**
 * Turns the colour history of each cell into log-likelihood ratios per slot.
 *
 * A cell's colour over time is  baseline + drift + amplitude * state(t) + noise.  None of these
 * parameters is known: reflections shift the baseline and shrink the amplitude differently in every
 * cell. They are estimated per cell together with the states (expectation-maximisation over a
 * two-state chain). Camera frames that straddle a slot border count towards both slots with the
 * right proportion, which is what makes slots as short as two camera frames readable.
 */

export interface DemodResult {
  /** Absolute index of the first slot in `llr`. */
  firstSlot: number;
  /** One array of DATA_ZONES values per slot; positive = state +1. */
  llr: Float32Array[];
  /** Typical pilot amplitude (linear R - G). */
  pilotAmp: number;
}

/** Colour transition on the display plus typical exposure blur. */
const TRANSITION_MS = 26;
/** Frames of one slot see the same particles, so they are not independent. */
const INDEPENDENT_FRAMES_PER_SLOT = 2;
const LLR_LIMIT = 8;

/**
 * @param frames        oldest first
 * @param originMs      start time of slot 0 (an even slot: positive pilots positive)
 * @param lastSlot      last complete slot to demodulate
 */
export function demodulate(
  frames: readonly PolarFrame[],
  map: CellMap,
  delays: Float32Array,
  originMs: number,
  slotMs: number,
  lastSlot: number
): DemodResult | null {
  const F = frames.length;
  const firstSlot = Math.floor((frames[0].timeMs - originMs) / slotMs);
  const S = lastSlot - firstSlot + 1;
  if (S < 2 || F < 4) return null;

  // 1. Pool texels into cells.
  const value = new Float32Array(F * TOTAL_ZONES);
  const cover = new Float32Array(F * TOTAL_ZONES);
  const full = new Float32Array(TOTAL_ZONES);
  for (let t = 0; t < POLAR_TEXELS; t++) if (map.cell[t] >= 0) full[map.cell[t]] += map.weight[t];
  for (let f = 0; f < F; f++) {
    const { signal, weight } = frames[f];
    const base = f * TOTAL_ZONES;
    for (let t = 0; t < POLAR_TEXELS; t++) {
      const z = map.cell[t];
      if (z < 0 || weight[t] <= 0) continue;
      value[base + z] += signal[t] * map.weight[t];
      cover[base + z] += map.weight[t];
    }
    for (let z = 0; z < TOTAL_ZONES; z++) {
      const w = cover[base + z];
      if (w > 0) {
        value[base + z] /= w;
        cover[base + z] = w / full[z];
      }
    }
  }

  // 2. Pilot amplitude sets the scale of what to expect from the data cells.
  const times = new Float64Array(F);
  for (let f = 0; f < F; f++) times[f] = frames[f].timeMs;
  const amps: number[] = [];
  for (const p of PILOT_ZONE_LIST) {
    let sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0;
    for (let f = 0; f < F; f++) {
      if (cover[f * TOTAL_ZONES + p.id] < 0.2) continue;
      const pos = (times[f] + delays[p.id] - originMs) / slotMs;
      const x = p.pilotSign * pilotLevel(pos, slotMs);
      const y = value[f * TOTAL_ZONES + p.id];
      sx += x; sy += y; sxx += x * x; sxy += x * y; n++;
    }
    const den = n * sxx - sx * sx;
    if (n >= 4 && den > 1e-9) amps.push((n * sxy - sx * sy) / den);
  }
  if (amps.length < 2) return null;
  amps.sort((a, b) => a - b);
  // Upper half: glare only ever shrinks the amplitude.
  const pilotAmp = Math.max(1e-4, amps[Math.floor(amps.length * 0.6)]);

  // 3. Each data cell on its own.
  const llr = Array.from({ length: S }, () => new Float32Array(DATA_ZONES));
  const chain = new CellChain(F, S);
  for (const z of DATA_ZONE_LIST) {
    chain.load(z.id, value, cover, times, delays[z.id], originMs, slotMs, firstSlot);
    chain.solve(pilotAmp, llr, z.dataIndex);
  }
  return { firstSlot, llr, pilotAmp };
}

/** Pilot waveform (+1 on even slots) at a position in slots, including the transition. */
function pilotLevel(pos: number, slotMs: number): number {
  const slot = Math.floor(pos);
  const parity = (slot & 1) === 0 ? 1 : -1;
  const w = blend(pos - slot, slotMs);
  return w < 0 ? parity * (1 + 2 * w) : parity * (1 - 2 * w);
}

/**
 * Share of the neighbouring slot in a frame taken at `frac` of a slot:
 * negative = previous slot, positive = next slot, magnitude 0..0.5.
 */
function blend(frac: number, slotMs: number): number {
  const half = Math.min(0.5, (0.5 * TRANSITION_MS) / slotMs);
  if (frac < half) return -0.5 * (1 - frac / half);
  if (frac > 1 - half) return 0.5 * (1 - (1 - frac) / half);
  return 0;
}

class CellChain {
  private n = 0;
  private readonly y: Float32Array;
  private readonly w: Float32Array;
  private readonly slot: Int32Array;
  /** Share of slot+1 in observation i. */
  private readonly share: Float32Array;
  private readonly tc: Float32Array;
  private readonly post: Float32Array;
  private readonly fwd: Float64Array;
  private readonly bwd: Float64Array;
  private readonly pair: Float64Array;
  private readonly seen: Uint8Array;

  constructor(frames: number, private readonly S: number) {
    this.y = new Float32Array(frames);
    this.w = new Float32Array(frames);
    this.slot = new Int32Array(frames);
    this.share = new Float32Array(frames);
    this.tc = new Float32Array(frames);
    this.post = new Float32Array(S);
    this.fwd = new Float64Array(S * 2);
    this.bwd = new Float64Array(S * 2);
    this.pair = new Float64Array(S * 4);
    this.seen = new Uint8Array(S);
  }

  load(
    zone: number,
    value: Float32Array,
    cover: Float32Array,
    times: Float64Array,
    delay: number,
    originMs: number,
    slotMs: number,
    firstSlot: number
  ): void {
    this.n = 0;
    this.seen.fill(0);
    for (let f = 0; f < times.length; f++) {
      const c = cover[f * TOTAL_ZONES + zone];
      if (c < 0.15) continue;
      const pos = (times[f] + delay - originMs) / slotMs - firstSlot;
      let s = Math.floor(pos);
      let b = blend(pos - s, slotMs);
      if (b < 0) {
        s -= 1;
        b = 1 + b;
      }
      // Observation covers slot s with share 1 - b and slot s + 1 with share b.
      if (s < 0) {
        if (b < 1) continue;
        s = 0;
        b = 0;
      }
      if (s >= this.S || (s === this.S - 1 && b > 0)) continue;
      const i = this.n++;
      this.y[i] = value[f * TOTAL_ZONES + zone];
      this.w[i] = c;
      this.slot[i] = s;
      this.share[i] = b;
      this.tc[i] = pos / this.S - 0.5;
      if (b < 0.6) this.seen[s] = 1;
      if (b > 0.4) this.seen[s + 1] = 1;
    }
  }

  solve(amp0: number, out: Float32Array[], index: number): void {
    const { n, S, y, w } = this;
    if (n < 4) return;
    let mean = 0;
    let wSum = 0;
    for (let i = 0; i < n; i++) {
      mean += w[i] * y[i];
      wSum += w[i];
    }
    mean /= wSum;
    let spread = 0;
    for (let i = 0; i < n; i++) spread += w[i] * (y[i] - mean) ** 2;
    spread = Math.sqrt(spread / wSum);

    const temper = Math.min(1, (INDEPENDENT_FRAMES_PER_SLOT * S) / n);
    const starts = [0, 0.85, -0.85];
    const logp = new Float64Array(starts.length);
    const probs = starts.map(() => new Float32Array(S));
    let top = -Infinity;
    starts.forEach((m, k) => {
      let d = mean - m * amp0;
      let slope = 0;
      let amp = m === 0 ? Math.max(0.4 * amp0, Math.min(1.6 * amp0, spread)) : amp0;
      let noise = 0.35 * amp0;
      let like = 0;
      for (let it = 0; it < 5; it++) {
        like = this.forwardBackward(d, slope, amp, noise, temper);
        // Regress y on the expected state. Priors: amplitude near the pilots', little drift.
        const fit = this.regress(amp0, noise, S >= 8);
        d = fit.d;
        slope = fit.slope;
        amp = Math.max(0.02 * amp0, fit.amp);
        noise = Math.max(0.16 * amp0, fit.noise);
      }
      like = this.forwardBackward(d, slope, amp, noise, temper);
      logp[k] = like - 0.5 * ((amp / amp0 - 1) / 0.55) ** 2;
      probs[k].set(this.post);
      top = Math.max(top, logp[k]);
    });

    for (let s = 0; s < S; s++) {
      if (!this.seen[s]) continue;
      let p = 1e-9;
      let q = 1e-9;
      for (let k = 0; k < starts.length; k++) {
        const g = Math.exp(logp[k] - top);
        p += g * probs[k][s];
        q += g * (1 - probs[k][s]);
      }
      out[s][index] = Math.max(-LLR_LIMIT, Math.min(LLR_LIMIT, Math.log(p / q)));
    }
  }

  /** Posterior of state +1 per slot into `post`; returns the log evidence. */
  private forwardBackward(d: number, slope: number, amp: number, noise: number, temper: number): number {
    const { S, n, pair, fwd, bwd, post } = this;
    pair.fill(0);
    const inv = temper / (2 * noise * noise);
    for (let i = 0; i < n; i++) {
      const s = this.slot[i];
      const b = this.share[i];
      const r = this.y[i] - d - slope * this.tc[i];
      const g = inv * this.w[i];
      const same = amp;
      const mixed = amp * (1 - 2 * b);
      const at = s * 4;
      // states (current, next): 0 = -1, 1 = +1
      pair[at] -= Math.min(16, g * (r + same) ** 2);
      pair[at + 1] -= Math.min(16, g * (r + mixed) ** 2);
      pair[at + 2] -= Math.min(16, g * (r - mixed) ** 2);
      pair[at + 3] -= Math.min(16, g * (r - same) ** 2);
    }
    fwd[0] = 0;
    fwd[1] = 0;
    for (let s = 0; s + 1 < S; s++) {
      fwd[2 * s + 2] = logAdd(fwd[2 * s] + pair[4 * s], fwd[2 * s + 1] + pair[4 * s + 2]);
      fwd[2 * s + 3] = logAdd(fwd[2 * s] + pair[4 * s + 1], fwd[2 * s + 1] + pair[4 * s + 3]);
    }
    const last = S - 1;
    // The last slot has no successor; its pair entries do not depend on "next".
    bwd[2 * last] = pair[4 * last];
    bwd[2 * last + 1] = pair[4 * last + 3];
    for (let s = last - 1; s >= 0; s--) {
      bwd[2 * s] = logAdd(pair[4 * s] + bwd[2 * s + 2], pair[4 * s + 1] + bwd[2 * s + 3]);
      bwd[2 * s + 1] = logAdd(pair[4 * s + 2] + bwd[2 * s + 2], pair[4 * s + 3] + bwd[2 * s + 3]);
    }
    for (let s = 0; s < S; s++) {
      const a = fwd[2 * s] + bwd[2 * s];
      const b = fwd[2 * s + 1] + bwd[2 * s + 1];
      post[s] = 1 / (1 + Math.exp(Math.max(-40, Math.min(40, a - b))));
    }
    return logAdd(bwd[0], bwd[1]) - temper * n * Math.log(noise);
  }

  private regress(
    amp0: number,
    noise: number,
    withDrift: boolean
  ): { d: number; slope: number; amp: number; noise: number } {
    const { n, y, w, tc, slot, share, post } = this;
    // Normal equations for [1, tc, x] with ridge priors.
    let s1 = 0, st = 0, sx = 0, stt = 0, stx = 0, sxx = 0, sy = 0, sty = 0, sxy = 0;
    for (let i = 0; i < n; i++) {
      const s = slot[i];
      const b = share[i];
      const p0 = 2 * post[s] - 1;
      const p1 = b > 0 ? 2 * post[s + 1] - 1 : 0;
      const x = (1 - b) * p0 + b * p1;
      const xx = x * x + (1 - b) ** 2 * (1 - p0 * p0) + b * b * (1 - p1 * p1);
      const g = w[i];
      s1 += g; st += g * tc[i]; sx += g * x;
      stt += g * tc[i] * tc[i]; stx += g * tc[i] * x; sxx += g * xx;
      sy += g * y[i]; sty += g * tc[i] * y[i]; sxy += g * x * y[i];
    }
    const ridge = (noise / amp0) ** 2;
    const pa = ridge / 0.3;
    sxx += pa;
    sxy += pa * amp0;
    stt += withDrift ? ridge : 1e9;
    // Solve the symmetric 3x3 system by elimination on the intercept.
    const mtt = stt - (st * st) / s1;
    const mtx = stx - (st * sx) / s1;
    const mxx = sxx - (sx * sx) / s1;
    const mty = sty - (st * sy) / s1;
    const mxy = sxy - (sx * sy) / s1;
    const det = mtt * mxx - mtx * mtx;
    const slope = det > 1e-12 ? (mty * mxx - mxy * mtx) / det : 0;
    const amp = det > 1e-12 ? (mxy * mtt - mty * mtx) / det : amp0;
    const d = (sy - slope * st - amp * sx) / s1;
    let res = 0;
    for (let i = 0; i < n; i++) {
      const s = slot[i];
      const b = share[i];
      const x = (1 - b) * (2 * post[s] - 1) + (b > 0 ? b * (2 * post[s + 1] - 1) : 0);
      res += w[i] * (y[i] - d - slope * tc[i] - amp * x) ** 2;
    }
    return { d, slope, amp, noise: Math.sqrt(res / s1) };
  }
}

function logAdd(a: number, b: number): number {
  const m = a > b ? a : b;
  const diff = a > b ? b - a : a - b;
  return diff < -30 ? m : m + Math.log1p(Math.exp(diff));
}
