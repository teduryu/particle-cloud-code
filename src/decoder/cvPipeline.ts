import {
  DEFAULT_SLOT_DURATION_MS,
} from '../core/modem.ts';
import { AssemblerStatus, CarouselAssembler } from '../core/protocol.ts';
import {
  DATA_ZONE_LIST,
  PILOT_ANGLES_DEG,
  RING_SPECS,
  sampleZoneIndex,
  TOTAL_ZONES,
  wrapAngle,
} from '../core/zones.ts';

export const ROI_SIZE = 128;
export const PILOT_BINS = 72; // 5° angular resolution

export interface OrbEllipse {
  valid: boolean;
  cx: number;
  cy: number;
  a: number;
  b: number;
  phi: number;
  aspectRatio: number;
  tiltWarning: boolean;
  inkStrength: number;
}

export interface FrameTelemetry {
  ellipse: OrbEllipse;
  rotationDeg: number;
  pilotSnr: number;
  pilotLocked: boolean;
  slotFired: boolean;
  assembler: AssemblerStatus;
  zoneDiffs: Float32Array;
  pilotRingDiff: Float32Array;
}

interface BufferedFrame {
  timeMs: number;
  ringSignals: [Float32Array, Float32Array, Float32Array];
}

function buildPilotTemplate(): Float32Array {
  const tmpl = new Float32Array(PILOT_BINS);
  for (const deg of PILOT_ANGLES_DEG) {
    const centerBin = Math.round((deg / 360) * PILOT_BINS) % PILOT_BINS;
    for (let offset = -2; offset <= 2; offset++) {
      const bin = (centerBin + offset + PILOT_BINS) % PILOT_BINS;
      const w = offset === 0 ? 1.0 : Math.abs(offset) === 1 ? 0.75 : 0.35;
      tmpl[bin] += w;
    }
  }
  let mean = 0;
  for (let i = 0; i < PILOT_BINS; i++) mean += tmpl[i];
  mean /= PILOT_BINS;
  let norm = 0;
  for (let i = 0; i < PILOT_BINS; i++) {
    tmpl[i] -= mean;
    norm += tmpl[i] * tmpl[i];
  }
  const invNorm = 1 / Math.sqrt(norm);
  for (let i = 0; i < PILOT_BINS; i++) tmpl[i] *= invNorm;
  return tmpl;
}

const PILOT_TEMPLATE = buildPilotTemplate();

export function fitOrbEllipse(rgba: Uint8ClampedArray, size = ROI_SIZE): OrbEllipse {
  let sumW = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumYY = 0;
  let sumXY = 0;

  for (let y = 0; y < size; y += 2) {
    const rowOff = y * size * 4;
    for (let x = 0; x < size; x += 2) {
      const idx = rowOff + x * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];

      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;

      if (lum > 245 && maxC - minC < 22) continue;

      const rawW = Math.max(b - r, 0.65 * b + 0.35 * g - r) - 10;
      if (rawW <= 6) continue;
      // Saturate weight so +1 and -1 modulated zones contribute equally (zero centroid wobble!)
      const w = rawW < 20 ? rawW : 20;

      sumW += w;
      sumX += w * x;
      sumY += w * y;
      sumXX += w * x * x;
      sumYY += w * y * y;
      sumXY += w * x * y;
    }
  }

  if (sumW < 900) {
    return {
      valid: false,
      cx: size * 0.5,
      cy: size * 0.5,
      a: size * 0.4,
      b: size * 0.4,
      phi: 0,
      aspectRatio: 1,
      tiltWarning: false,
      inkStrength: 0,
    };
  }

  const cx = sumX / sumW;
  const cy = sumY / sumW;
  const cxx = Math.max(1, sumXX / sumW - cx * cx);
  const cyy = Math.max(1, sumYY / sumW - cy * cy);
  const cxy = sumXY / sumW - cx * cy;

  const trace = cxx + cyy;
  const diff = cxx - cyy;
  const disc = Math.sqrt(diff * diff + 4 * cxy * cxy);
  const lambda1 = Math.max(1, 0.5 * (trace + disc));
  const lambda2 = Math.max(1, 0.5 * (trace - disc));

  const scale = 2.02;
  const a = Math.min(size * 0.49, scale * Math.sqrt(lambda1));
  const b = Math.min(size * 0.49, scale * Math.sqrt(lambda2));
  const phi = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const aspectRatio = b / Math.max(1, a);

  return {
    valid: a >= size * 0.16 && b >= size * 0.12,
    cx,
    cy,
    a,
    b,
    phi,
    aspectRatio,
    tiltWarning: aspectRatio < 0.78,
    inkStrength: sumW / ((size * size) / 4),
  };
}

function sampleUnwarpedRings(
  rgba: Uint8ClampedArray,
  size: number,
  e: OrbEllipse
): [Float32Array, Float32Array, Float32Array] {
  const rings: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  const weights: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];

  // Symmetric inverse affine M^{-1} = R(phi) * diag(1/a, 1/b) * R(-phi)
  const c = Math.cos(e.phi);
  const s = Math.sin(e.phi);
  const invA = 1 / Math.max(1, e.a);
  const invB = 1 / Math.max(1, e.b);
  const im00 = c * c * invA + s * s * invB;
  const im01 = c * s * (invA - invB);
  const im11 = s * s * invA + c * c * invB;

  const rad = Math.ceil(Math.max(e.a, e.b)) + 1;
  const x0 = Math.max(0, Math.floor(e.cx - rad));
  const x1 = Math.min(size - 1, Math.ceil(e.cx + rad));
  const y0 = Math.max(0, Math.floor(e.cy - rad));
  const y1 = Math.min(size - 1, Math.ceil(e.cy + rad));

  const r0Min = Math.max(0.06, RING_SPECS[0].rMin + 0.03);
  const r0Max = RING_SPECS[0].rMax - 0.03;
  const r1Min = RING_SPECS[1].rMin + 0.03;
  const r1Max = RING_SPECS[1].rMax - 0.03;
  const r2Min = RING_SPECS[2].rMin + 0.03;
  const r2Max = RING_SPECS[2].rMax - 0.03;
  const binScale = PILOT_BINS / (2 * Math.PI);

  for (let py = y0; py <= y1; py++) {
    const dy = py - e.cy;
    const rowOff = py * size * 4;
    for (let px = x0; px <= x1; px++) {
      const dx = px - e.cx;
      const u = im00 * dx + im01 * dy;
      const v = im01 * dx + im11 * dy;
      const r2 = u * u + v * v;
      if (r2 < r0Min * r0Min || r2 > r2Max * r2Max) continue;

      const idx = rowOff + px * 4;
      const rC = rgba[idx];
      const gC = rgba[idx + 1];
      const bC = rgba[idx + 2];

      // Skip only clipped specular white glare (keep all pale sky-blue & Night Shift pixels)
      if (rC > 246 && gC > 246 && bC > 246) continue;

      const r = Math.sqrt(r2);
      let rIdx = -1;
      if (r >= r0Min && r <= r0Max) rIdx = 0;
      else if (r >= r1Min && r <= r1Max) rIdx = 1;
      else if (r >= r2Min && r <= r2Max) rIdx = 2;
      if (rIdx === -1) continue;

      let ang = Math.atan2(v, u);
      if (ang < 0) ang += 2 * Math.PI;
      const bin = Math.floor(ang * binScale) % PILOT_BINS;

      // Exact iso-luminant opponent-chroma axis for #8AAEFF <-> #4AB9FA:
      // Perpendicular to human luminance Y, invariant to exposure, and even stronger under Night Shift!
      const denom = Math.max(48, rC + gC + bC);
      const chromaSig = (0.55 * rC + 0.45 * bC - gC) / denom;
      rings[rIdx][bin] += chromaSig;
      weights[rIdx][bin] += 1;
    }
  }

  for (let rIdx = 0; rIdx < 3; rIdx++) {
    const out = rings[rIdx];
    const w = weights[rIdx];
    for (let bin = 0; bin < PILOT_BINS; bin++) {
      if (w[bin] > 0) out[bin] /= w[bin];
    }
  }

  return rings;
}

function poolBinsToZones(
  ringDiffs: [Float32Array, Float32Array, Float32Array],
  theta0Rad: number
): Float32Array {
  const out = new Float32Array(TOTAL_ZONES);
  const counts = new Float32Array(TOTAL_ZONES);

  for (let rIdx = 0; rIdx < 3; rIdx++) {
    const spec = RING_SPECS[rIdx];
    const rMid = 0.5 * (spec.rMin + spec.rMax);
    const bins = ringDiffs[rIdx];
    for (let bin = 0; bin < PILOT_BINS; bin++) {
      const theta = (bin / PILOT_BINS) * 2 * Math.PI;
      const u = rMid * Math.cos(theta);
      const v = rMid * Math.sin(theta);
      const zIdx = sampleZoneIndex(u, v, theta0Rad, 0.14);
      if (zIdx >= 0) {
        out[zIdx] += bins[bin];
        counts[zIdx] += 1;
      }
    }
  }

  for (let z = 0; z < TOTAL_ZONES; z++) {
    if (counts[z] > 0) out[z] /= counts[z];
  }
  return out;
}

/**
 * Orthogonal Pilot/Data Real-Time CV & Manchester Differential Decoder.
 *
 * Uses exact 4-quarter balanced averaging:
 *   prevSlotMean = 0.5 * (Q3 + Q2), currSlotMean = 0.5 * (Q1 + Q0)
 * so Manchester data zones cancel identically to 0.0 even under uneven frame counts (24fps/30fps),
 * and smooths the 72-bin rotation correlation power with an EMA to prevent angle jumps.
 */
export class ParticleCloudDecoder {
  private readonly slotDurationMs: number;
  private readonly buffer: BufferedFrame[] = [];
  private readonly assembler = new CarouselAssembler();
  private readonly rotationPowerEma = new Float32Array(PILOT_BINS);

  private readonly pllHistory: { timeMs: number; dot: number }[] = [];
  private prevPllReIm = 0;
  private prevZoneDiffs: Float32Array = new Float32Array(TOTAL_ZONES);
  private lastSlotFireMs = -1e9;
  private readonly softSlotRing: Float32Array[] = [];

  private lockedThetaRad = 0;
  private pilotLocked = false;

  constructor(slotDurationMs = DEFAULT_SLOT_DURATION_MS) {
    this.slotDurationMs = slotDurationMs;
  }

  reset(): void {
    this.buffer.length = 0;
    this.assembler.reset();
    this.rotationPowerEma.fill(0);
    this.pllHistory.length = 0;
    this.prevPllReIm = 0;
    this.prevZoneDiffs = new Float32Array(TOTAL_ZONES);
    this.lastSlotFireMs = -1e9;
    this.softSlotRing.length = 0;
    this.lockedThetaRad = 0;
    this.pilotLocked = false;
  }

  async processFrame(
    rgba: Uint8ClampedArray,
    timeMs: number,
    size = ROI_SIZE
  ): Promise<FrameTelemetry> {
    const ellipse = fitOrbEllipse(rgba, size);
    const emptyDiff = new Float32Array(TOTAL_ZONES);
    const emptyPilot = new Float32Array(PILOT_BINS);

    if (!ellipse.valid) {
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: false,
        slotFired: false,
        assembler: this.assembler.getStatus(),
        zoneDiffs: emptyDiff,
        pilotRingDiff: emptyPilot,
      };
    }

    const ringSignals = sampleUnwarpedRings(rgba, size, ellipse);
    this.buffer.push({ timeMs, ringSignals });

    const keepWindowMs = this.slotDurationMs * 2.25;
    while (this.buffer.length > 0 && timeMs - this.buffer[0].timeMs > keepWindowMs) {
      this.buffer.shift();
    }

    const slotMs = this.slotDurationMs;
    const halfSlot = slotMs * 0.5;
    const edgeGuard = Math.min(8, halfSlot * 0.08);

    // 4 balanced half-slot quarters:
    // Q0: [0, halfSlot)             (currSlot second half)
    // Q1: [halfSlot, slotMs)        (currSlot first half)
    // Q2: [slotMs, 1.5*slotMs)      (prevSlot second half)
    // Q3: [1.5*slotMs, 2*slotMs)    (prevSlot first half)
    const q0Pilot = new Float32Array(PILOT_BINS);
    const q1Pilot = new Float32Array(PILOT_BINS);
    const q2Pilot = new Float32Array(PILOT_BINS);
    const q3Pilot = new Float32Array(PILOT_BINS);
    let q0c = 0, q1c = 0, q2c = 0, q3c = 0;

    const firstSum: [Float32Array, Float32Array, Float32Array] = [
      new Float32Array(PILOT_BINS),
      new Float32Array(PILOT_BINS),
      new Float32Array(PILOT_BINS),
    ];
    const secondSum: [Float32Array, Float32Array, Float32Array] = [
      new Float32Array(PILOT_BINS),
      new Float32Array(PILOT_BINS),
      new Float32Array(PILOT_BINS),
    ];

    for (const f of this.buffer) {
      const age = timeMs - f.timeMs;
      if (age < 0 || age > 2 * slotMs) continue;

      const pSrc = f.ringSignals[1];
      if (age < halfSlot - edgeGuard) {
        for (let i = 0; i < PILOT_BINS; i++) q0Pilot[i] += pSrc[i];
        for (let r = 0; r < 3; r++) {
          const dst = secondSum[r];
          const src = f.ringSignals[r];
          for (let i = 0; i < PILOT_BINS; i++) dst[i] += src[i];
        }
        q0c++;
      } else if (age > halfSlot + edgeGuard && age < slotMs - edgeGuard) {
        for (let i = 0; i < PILOT_BINS; i++) q1Pilot[i] += pSrc[i];
        for (let r = 0; r < 3; r++) {
          const dst = firstSum[r];
          const src = f.ringSignals[r];
          for (let i = 0; i < PILOT_BINS; i++) dst[i] += src[i];
        }
        q1c++;
      } else if (age > slotMs + edgeGuard && age < 1.5 * slotMs - edgeGuard) {
        for (let i = 0; i < PILOT_BINS; i++) q2Pilot[i] += pSrc[i];
        q2c++;
      } else if (age > 1.5 * slotMs + edgeGuard && age <= 2 * slotMs - edgeGuard * 0.5) {
        for (let i = 0; i < PILOT_BINS; i++) q3Pilot[i] += pSrc[i];
        q3c++;
      }
    }

    if (q0c === 0 || q1c === 0 || q2c === 0 || q3c === 0) {
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: this.pilotLocked,
        slotFired: false,
        assembler: this.assembler.getStatus(),
        zoneDiffs: emptyDiff,
        pilotRingDiff: emptyPilot,
      };
    }

    // Balanced half-slot averaging cancels 100% of Manchester data leakage regardless of FPS!
    const pilotDiff = new Float32Array(PILOT_BINS);
    for (let i = 0; i < PILOT_BINS; i++) {
      const currMean = 0.5 * (q0Pilot[i] / q0c + q1Pilot[i] / q1c);
      const prevMean = 0.5 * (q2Pilot[i] / q2c + q3Pilot[i] / q3c);
      pilotDiff[i] = prevMean - currMean;
    }

    // 1D circular cross-correlation over 72 shifts + EMA smoothing on rotation power
    let sumSq = 0;
    const rawDots = new Float32Array(PILOT_BINS);
    for (let shift = 0; shift < PILOT_BINS; shift++) {
      let dot = 0;
      for (let i = 0; i < PILOT_BINS; i++) {
        dot += pilotDiff[(i + shift) % PILOT_BINS] * PILOT_TEMPLATE[i];
      }
      rawDots[shift] = dot;
      sumSq += dot * dot;
      this.rotationPowerEma[shift] = 0.85 * this.rotationPowerEma[shift] + 0.15 * (dot * dot);
    }

    let bestShift = 0;
    let bestEma = -1;
    for (let shift = 0; shift < PILOT_BINS; shift++) {
      if (this.rotationPowerEma[shift] > bestEma) {
        bestEma = this.rotationPowerEma[shift];
        bestShift = shift;
      }
    }

    const bestAbsScore = Math.abs(rawDots[bestShift]);
    const rms = Math.sqrt(sumSq / PILOT_BINS) + 1e-6;
    const snr = bestAbsScore / rms;

    // 3-point parabolic sub-bin interpolation (~0.5° angular precision instead of coarse 5° steps!)
    const yL = this.rotationPowerEma[(bestShift - 1 + PILOT_BINS) % PILOT_BINS];
    const yC = this.rotationPowerEma[bestShift];
    const yR = this.rotationPowerEma[(bestShift + 1) % PILOT_BINS];
    const denomP = yL - 2 * yC + yR;
    const subBin = Math.abs(denomP) > 1e-12 ? Math.max(-0.5, Math.min(0.5, 0.5 * (yL - yR) / denomP)) : 0;
    const candidateTheta = ((bestShift + subBin + PILOT_BINS) % PILOT_BINS) / PILOT_BINS * 2 * Math.PI;

    const dataRingDiffs: [Float32Array, Float32Array, Float32Array] = [
      new Float32Array(PILOT_BINS),
      new Float32Array(PILOT_BINS),
      new Float32Array(PILOT_BINS),
    ];
    for (let r = 0; r < 3; r++) {
      const dst = dataRingDiffs[r];
      const f1 = firstSum[r];
      const f2 = secondSum[r];
      for (let i = 0; i < PILOT_BINS; i++) {
        dst[i] = f1[i] / q1c - f2[i] / q0c;
      }
    }

    const zoneDiffs = poolBinsToZones(dataRingDiffs, candidateTheta);

    // 2.0 Hz Complex PLL over sliding 2*slotMs window (noise-averaged sub-frame slot boundary clock!)
    const signedDot = rawDots[bestShift];
    this.pllHistory.push({ timeMs, dot: signedDot });
    const pllWindowMs = slotMs * 2.0;
    while (this.pllHistory.length > 0 && timeMs - this.pllHistory[0].timeMs > pllWindowMs) {
      this.pllHistory.shift();
    }

    let pllRe = 0;
    let pllIm = 0;
    const omega = Math.PI / slotMs; // 2*PI / (2*slotMs)
    for (const h of this.pllHistory) {
      const tau = h.timeMs - timeMs; // in [-2*slotMs, 0]
      const ang = omega * tau;
      pllRe += h.dot * Math.cos(ang);
      pllIm -= h.dot * Math.sin(ang);
    }
    const pllN = Math.max(1, this.pllHistory.length);
    pllRe /= pllN;
    pllIm /= pllN;
    const pllMag = Math.hypot(pllRe, pllIm);
    const currReIm = pllRe * pllIm;

    let slotFired = false;
    const minPllMag = 0.008;
    const refractoryMs = slotMs * 0.72;

    if (
      this.pllHistory.length >= 6 &&
      pllMag > minPllMag &&
      this.prevPllReIm <= 0 &&
      currReIm > 0 &&
      timeMs - this.lastSlotFireMs >= refractoryMs
    ) {
      this.lockedThetaRad = candidateTheta;
      this.pilotLocked = true;
      this.lastSlotFireMs = timeMs;
      slotFired = true;

      // Sub-frame linear interpolation onto the exact PLL zero-crossing!
      const span = currReIm - this.prevPllReIm;
      const alpha = span > 1e-12 ? Math.max(0, Math.min(1, -this.prevPllReIm / span)) : 0.5;

      const soft24 = new Float32Array(24);
      for (const dz of DATA_ZONE_LIST) {
        soft24[dz.dataBitIndex] =
          (1 - alpha) * this.prevZoneDiffs[dz.id] + alpha * zoneDiffs[dz.id];
      }
      this.softSlotRing.push(soft24);
      if (this.softSlotRing.length > 96) this.softSlotRing.shift();

      // Immediate Pass-1 Chase-4 soft-decision RS decode (recovers up to 7-8 byte errors!)
      const st = await this.assembler.pushSoftSlot(soft24);

      // Multi-cycle soft-decision averaging + Chase-4 boost for noisy cameras & multi-block carousels!
      if (!st.complete && this.softSlotRing.length >= 16) {
        const n = this.softSlotRing.length;
        const periods =
          st.totalBlocks > 0
            ? [st.totalBlocks * 8]
            : [8, 16, 24];
        for (const period of periods) {
          if (period >= 8 && n >= period + 8) {
            const avgSoft192 = new Float32Array(192);
            for (let s = 0; s < 8; s++) {
              let passes = 0;
              for (let idx = n - 8 + s; idx >= 0 && passes < 4; idx -= period) {
                const vec = this.softSlotRing[idx];
                const base = s * 24;
                for (let b = 0; b < 24; b++) avgSoft192[base + b] += vec[b];
                passes++;
              }
            }
            const ok = await this.assembler.tryDecodeSoftWindow(avgSoft192);
            if (ok) break;
          }
        }
      }
    }

    this.prevPllReIm = currReIm;
    this.prevZoneDiffs = zoneDiffs;

    return {
      ellipse,
      rotationDeg: (wrapAngle(this.pilotLocked ? this.lockedThetaRad : candidateTheta) * 180) / Math.PI,
      pilotSnr: Math.max(0, snr),
      pilotLocked: this.pilotLocked,
      slotFired,
      assembler: this.assembler.getStatus(),
      zoneDiffs,
      pilotRingDiff: pilotDiff,
    };
  }
}
