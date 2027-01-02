import { PILOT_ZONE_LIST, sampleZoneIndex, TOTAL_ZONES, zonePurity, ZONES } from '../core/zones.ts';
import { projectiveDiskToEllipseNorm, projectiveEllipseNormToDisk } from './geometry.ts';
import {
  PolarFrame,
  POLAR_HEIGHT,
  POLAR_R_MAX,
  POLAR_TEXELS,
  POLAR_WIDTH,
  texelAngle,
  texelRadius,
} from './polar.ts';

/**
 * Finds how the pattern is turned, tilted and timed, from the pilot cells alone.
 *
 * Pilots flip every slot, so they form a pure tone at half the slot rate while data cells spread
 * over all frequencies. The tone is measured per texel over the whole frame buffer, which cancels
 * static reflections and page colours, and is then matched against the signed pilot layout over all
 * rotations and a range of perspective strengths.
 */

export interface Orientation {
  /** Pattern rotation in image space. */
  thetaRad: number;
  /** Signed perspective strength along the ellipse's minor axis. */
  projK: number;
  /** Start time (ms) of some even slot. */
  slotOriginMs: number;
  /** Match strength relative to the average over all rotations. */
  score: number;
}

const cosBin = Float64Array.from({ length: POLAR_WIDTH }, (_, b) => Math.cos(texelAngle(b)));
const sinBin = Float64Array.from({ length: POLAR_WIDTH }, (_, b) => Math.sin(texelAngle(b)));

/** Signed pilot template at rotation 0: texel row, bin and weight. */
const TEMPLATE: { row: number; bin: number; w: number }[] = [];
{
  const pilotSign = new Map(PILOT_ZONE_LIST.map((z) => [z.id, z.pilotSign]));
  for (let row = 0; row < POLAR_HEIGHT; row++) {
    for (let bin = 0; bin < POLAR_WIDTH; bin++) {
      const r = texelRadius(row);
      const u = r * cosBin[bin];
      const v = r * sinBin[bin];
      const sign = pilotSign.get(sampleZoneIndex(u, v));
      const purity = zonePurity(u, v);
      // Texels cover an area proportional to r.
      if (sign && purity > 0.2) TEMPLATE.push({ row, bin, w: sign * purity * r });
    }
  }
}

const K_STEP = 0.04;
const MAX_K = 0.28;

const meanSum = new Float64Array(POLAR_TEXELS);
const weightSum = new Float64Array(POLAR_TEXELS);
const toneRe = new Float64Array(POLAR_TEXELS);
const toneIm = new Float64Array(POLAR_TEXELS);
const flatRe = new Float64Array(POLAR_TEXELS * 2);
const flatIm = new Float64Array(POLAR_TEXELS * 2);
const diskOut = new Float64Array(2);

/** Time offset (ms) of every texel against the frame time, from the rolling shutter. */
export function rowDelay(
  ellipse: { a: number; b: number; phi: number; cy: number },
  roiSize: number,
  skewMs: number,
  out: Float32Array
): void {
  const c = Math.cos(ellipse.phi);
  const s = Math.sin(ellipse.phi);
  for (let row = 0; row < POLAR_HEIGHT; row++) {
    const r = texelRadius(row);
    for (let bin = 0; bin < POLAR_WIDTH; bin++) {
      const ux = r * cosBin[bin];
      const uy = r * sinBin[bin];
      const xe = (c * ux + s * uy) * ellipse.a;
      const ye = (-s * ux + c * uy) * ellipse.b;
      const y = ellipse.cy + s * xe + c * ye;
      out[row * POLAR_WIDTH + bin] = (y / roiSize - 0.5) * skewMs;
    }
  }
}

/** Nearest texel of an ellipse-frame point, or -1 outside. */
function texelAt(xe: number, ye: number, c: number, s: number): number {
  const row = Math.floor((Math.hypot(xe, ye) / POLAR_R_MAX) * POLAR_HEIGHT);
  if (row >= POLAR_HEIGHT) return -1;
  let ang = Math.atan2(s * xe + c * ye, c * xe - s * ye);
  if (ang < 0) ang += 2 * Math.PI;
  return row * POLAR_WIDTH + (Math.floor((ang / (2 * Math.PI)) * POLAR_WIDTH) % POLAR_WIDTH);
}

/**
 * Best orientations, strongest first. `frames` must span at least about three slots.
 */
export function findOrientations(
  frames: readonly PolarFrame[],
  delay: Float32Array,
  ellipse: { phi: number; aspectRatio: number },
  slotMs: number,
  maxResults: number
): Orientation[] {
  meanSum.fill(0);
  weightSum.fill(0);
  toneRe.fill(0);
  toneIm.fill(0);
  for (const f of frames) {
    for (let t = 0; t < POLAR_TEXELS; t++) {
      const w = f.weight[t] > 0 ? 1 : 0;
      meanSum[t] += w * f.signal[t];
      weightSum[t] += w;
    }
  }
  const omega = Math.PI / slotMs;
  const t0 = frames[0].timeMs;
  for (const f of frames) {
    const co = Math.cos(omega * (f.timeMs - t0));
    const si = Math.sin(omega * (f.timeMs - t0));
    for (let t = 0; t < POLAR_TEXELS; t++) {
      if (f.weight[t] <= 0) continue;
      const v = f.signal[t] - meanSum[t] / weightSum[t];
      toneRe[t] += v * co;
      toneIm[t] += v * si;
    }
  }
  const minSeen = frames.length * 0.4;
  let energy = 0;
  let seen = 0;
  for (let t = 0; t < POLAR_TEXELS; t++) {
    if (weightSum[t] < minSeen) {
      toneRe[t] = 0;
      toneIm[t] = 0;
      continue;
    }
    // Shift each texel to the frame's own clock (rolling shutter).
    const cd = Math.cos(omega * delay[t]);
    const sd = Math.sin(omega * delay[t]);
    const re = (toneRe[t] * cd - toneIm[t] * sd) / weightSum[t];
    const im = (toneRe[t] * sd + toneIm[t] * cd) / weightSum[t];
    toneRe[t] = re;
    toneIm[t] = im;
    energy += re * re + im * im;
    seen++;
  }
  if (seen < POLAR_TEXELS * 0.25 || energy <= 0) return [];
  // Limit single texels (moving reflection edges) to about twice the typical tone.
  const cap = 2 * Math.sqrt(energy / seen);
  for (let t = 0; t < POLAR_TEXELS; t++) {
    const m = Math.hypot(toneRe[t], toneIm[t]);
    if (m > cap) {
      toneRe[t] *= cap / m;
      toneIm[t] *= cap / m;
    }
  }

  const c = Math.cos(ellipse.phi);
  const s = Math.sin(ellipse.phi);
  const ar = Math.min(1, ellipse.aspectRatio);
  // A circle seen at tilt angle a has aspect cos(a); perspective strength is sin(a) * R / distance.
  const limit = ar > 0.985 ? 0 : Math.min(MAX_K, 0.5 * Math.sqrt(1 - ar * ar));
  const kSteps = Math.floor(limit / K_STEP);

  const found: (Orientation & { shift: number })[] = [];
  for (let ki = -kSteps; ki <= kSteps; ki++) {
    const k = ki * K_STEP;
    warpTone(k, c, s);
    const mags = new Float64Array(POLAR_WIDTH);
    const res = new Float64Array(POLAR_WIDTH);
    const ims = new Float64Array(POLAR_WIDTH);
    let sumSq = 0;
    for (let shift = 0; shift < POLAR_WIDTH; shift++) {
      let re = 0;
      let im = 0;
      for (const t of TEMPLATE) {
        const at = t.row * 2 * POLAR_WIDTH + t.bin + shift;
        re += t.w * flatRe[at];
        im += t.w * flatIm[at];
      }
      mags[shift] = Math.hypot(re, im);
      res[shift] = re;
      ims[shift] = im;
      sumSq += mags[shift] ** 2;
    }
    const rms = Math.sqrt(sumSq / POLAR_WIDTH) + 1e-12;
    for (let shift = 0; shift < POLAR_WIDTH; shift++) {
      const prev = mags[(shift + POLAR_WIDTH - 1) % POLAR_WIDTH];
      const next = mags[(shift + 1) % POLAR_WIDTH];
      const m = mags[shift];
      if (m < prev || m <= next || m < 1.8 * rms) continue;
      const curve = prev - 2 * m + next;
      const sub = curve < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (prev - next)) / curve)) : 0;
      const tau = -Math.atan2(res[shift], ims[shift]) / omega;
      found.push({
        thetaRad: ((shift + sub) / POLAR_WIDTH) * 2 * Math.PI,
        projK: k,
        slotOriginMs: t0 + tau,
        score: m / rms,
        shift,
      });
    }
  }
  found.sort((x, y) => y.score - x.score);
  const out: Orientation[] = [];
  const taken: number[] = [];
  for (const f of found) {
    const near = taken.some((q) => {
      const d = Math.abs(q - f.shift);
      return Math.min(d, POLAR_WIDTH - d) <= 3;
    });
    if (near) continue;
    taken.push(f.shift);
    out.push({ thetaRad: f.thetaRad, projK: f.projK, slotOriginMs: f.slotOriginMs, score: f.score });
    if (out.length >= maxResults) break;
  }
  return out;
}

/** Resample the tone map onto the flat disk for perspective strength k (rows doubled for wrap-free shifts). */
function warpTone(k: number, c: number, s: number): void {
  for (let row = 0; row < POLAR_HEIGHT; row++) {
    const r = texelRadius(row);
    for (let bin = 0; bin < POLAR_WIDTH; bin++) {
      let t = row * POLAR_WIDTH + bin;
      if (k !== 0) {
        const u = r * cosBin[bin];
        const v = r * sinBin[bin];
        projectiveDiskToEllipseNorm(c * u + s * v, -s * u + c * v, k, diskOut);
        t = texelAt(diskOut[0], diskOut[1], c, s);
      }
      const at = row * 2 * POLAR_WIDTH + bin;
      const re = t < 0 ? 0 : toneRe[t];
      const im = t < 0 ? 0 : toneIm[t];
      flatRe[at] = re;
      flatRe[at + POLAR_WIDTH] = re;
      flatIm[at] = im;
      flatIm[at + POLAR_WIDTH] = im;
    }
  }
}

export interface CellMap {
  /** Cell id per texel, -1 = unused. */
  readonly cell: Int16Array;
  readonly weight: Float32Array;
}

/** Assign every texel to the cell it shows under the given orientation. */
export function buildCellMap(
  o: { thetaRad: number; projK: number },
  phi: number,
  out: CellMap = { cell: new Int16Array(POLAR_TEXELS), weight: new Float32Array(POLAR_TEXELS) }
): CellMap {
  const c = Math.cos(phi);
  const s = Math.sin(phi);
  for (let row = 0; row < POLAR_HEIGHT; row++) {
    const r = texelRadius(row);
    for (let bin = 0; bin < POLAR_WIDTH; bin++) {
      const t = row * POLAR_WIDTH + bin;
      const ux = r * cosBin[bin];
      const uy = r * sinBin[bin];
      projectiveEllipseNormToDisk(c * ux + s * uy, -s * ux + c * uy, o.projK, diskOut);
      const u = c * diskOut[0] - s * diskOut[1];
      const v = s * diskOut[0] + c * diskOut[1];
      const purity = zonePurity(u, v, o.thetaRad);
      out.cell[t] = purity > 0.05 ? sampleZoneIndex(u, v, o.thetaRad) : -1;
      out.weight[t] = purity * r;
    }
  }
  return out;
}

/** Mean texel delay per cell. */
export function cellDelays(map: CellMap, delay: Float32Array): Float32Array {
  const sum = new Float32Array(TOTAL_ZONES);
  const w = new Float32Array(TOTAL_ZONES);
  for (let t = 0; t < POLAR_TEXELS; t++) {
    const z = map.cell[t];
    if (z < 0) continue;
    sum[z] += delay[t] * map.weight[t];
    w[z] += map.weight[t];
  }
  for (const z of ZONES) sum[z.id] = w[z.id] > 0 ? sum[z.id] / w[z.id] : 0;
  return sum;
}
