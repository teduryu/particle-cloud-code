import {
  DEFAULT_SLOT_DURATION_MS,
} from '../core/modem.ts';
import { AssemblerStatus, CarouselAssembler } from '../core/protocol.ts';
import { RS_PROFILE_SHORT, RS_PROFILE_STANDARD } from '../core/rs.ts';
import {
  DATA_ZONE_LIST,
  DATA_ZONES,
  PILOT_ANGLES_DEG,
  PILOT_RING_INDEX,
  PILOT_ZONE_LIST,
  RING_SPECS,
  sampleZoneIndex,
  TOTAL_ZONES,
  wrapAngle,
} from '../core/zones.ts';
import {
  composeProjectiveBoost,
  fitEllipseHalirFlusserIrls,
  HF_OUT_A,
  HF_OUT_B,
  HF_OUT_CX,
  HF_OUT_CY,
  HF_OUT_LEN,
  HF_OUT_PHI,
  projectiveTrueCenter,
} from './geometry.ts';
import { POLAR_HEIGHT, POLAR_WIDTH } from './glUnwarp.ts';
import {
  GeometryKalmanTracker,
  PhaseWrappedPll,
  RollingShutterCompensator,
} from './tracker.ts';

export const ROI_SIZE = 128;
export const PILOT_BINS = 120; // 3° angular resolution (exact 30/10/6 bins per Ring 0/1/2 sector)

const MAX_SAMPLES_PER_BIN = 64;
const MAX_FRAME_BUFFER = 72;
const MAX_SOFT_SLOT_RING = 288;
const RIM_RAYS = 36; // 10° angular rays for glare-immune outer-rim refinement

// Precomputed polar bin unit vectors (zero trig in hot inner loops)
const BIN_COS = new Float64Array(PILOT_BINS);
const BIN_SIN = new Float64Array(PILOT_BINS);
for (let bin = 0; bin < PILOT_BINS; bin++) {
  const theta = ((bin + 0.5) / PILOT_BINS) * 2 * Math.PI;
  BIN_COS[bin] = Math.cos(theta);
  BIN_SIN[bin] = Math.sin(theta);
}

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
  /** Estimated background luminance (0..255) for downstream soft-glare rejection. */
  bgLum?: number;
  /** Estimated perimeter background RGB (0..255) for blue-ink / background-gap separation. */
  bgR?: number;
  bgG?: number;
  bgB?: number;
  /** Signed projective boost k along minor axis (0 = affine). */
  projK?: number;
  /** Projectively corrected canonical orb origin (u=0, v=0) in ROI pixels. */
  trueCx?: number;
  trueCy?: number;
}

export interface RingDiagStats {
  ring: number;
  zones: number;
  meanAbsLlr: number;
  meanDiffMag: number;
  meanValidRatio: number;
  onesRatio: number;
  biasScale?: number;
}

export interface FrameTelemetry {
  ellipse: OrbEllipse;
  rotationDeg: number;
  pilotSnr: number;
  pilotLocked: boolean;
  slotFired: boolean;
  /** Smoothed pilot carrier amplitude (for real-device debug diagnostics). */
  pilotAmp?: number;
  /** Fraction of valid data zones currently decoded as bit=1 (for real-device debug diagnostics). */
  onesRatio?: number;
  /** Per-ring (R0/R1/R2) data-zone signal, validity, and bit-balance summary. */
  ringStats?: readonly RingDiagStats[];
  /** Slot-boundary RS + softSlotPool decode duration in ms (present when slotFired=true). */
  slotDecodeMs?: number;
  /** Number of slots currently buffered in the cross-pass softSlotPool. */
  softSlotCount?: number;
  /** Current consecutive severe-tilt warning streak count. */
  tiltWarnStreak?: number;
  /** Cumulative invalid-ellipse frames since init/reset. */
  invalidEllipseCount?: number;
  /** Current Stage-B projective boost confidence in [0, 1]. */
  projKConfidence?: number;
  /** Current estimated rolling-shutter skew across the ROI in ms. */
  rsSkewMs?: number;
  assembler: AssemblerStatus;
  /** Borrowed zero-GC scratch view valid until the next processFrame/processPolarFrame call. */
  zoneDiffs: Float32Array;
  /** Borrowed zero-GC scratch view valid until the next processFrame/processPolarFrame call. */
  pilotRingDiff: Float32Array;
}

interface BufferedFrame {
  timeMs: number;
  ringSignals: [Float32Array, Float32Array, Float32Array];
  ringWeights: [Float32Array, Float32Array, Float32Array];
}

// Preallocated module-level scratch for fitOrbEllipse (zero GC in worker)
const BG_SCRATCH_CAP = 256;
const bgRScratch = new Float32Array(BG_SCRATCH_CAP);
const bgGScratch = new Float32Array(BG_SCRATCH_CAP);
const bgBScratch = new Float32Array(BG_SCRATCH_CAP);
const rimX = new Float32Array(RIM_RAYS);
const rimY = new Float32Array(RIM_RAYS);
const rimValid = new Uint8Array(RIM_RAYS);
const hfOutScratch = new Float64Array(HF_OUT_LEN);
const PROJ_GRID_DELTAS = [-0.30, -0.25, -0.20, -0.15, -0.10, -0.05, 0.0, 0.05, 0.10, 0.15, 0.20, 0.25, 0.30] as const;
const PROJ_REFINE_DELTAS = [-0.03, 0.0, 0.03] as const;
const LAG_JITTER_DELTAS = [0, -1, 1] as const;

function insertionSortInPlace(arr: Float32Array, n: number): void {
  for (let i = 1; i < n; i++) {
    const key = arr[i];
    let j = i - 1;
    while (j >= 0 && arr[j] > key) {
      arr[j + 1] = arr[j];
      j--;
    }
    arr[j + 1] = key;
  }
}

function medianSorted(arr: Float32Array, n: number): number {
  const mid = n >> 1;
  return (n & 1) === 1 ? arr[mid] : 0.5 * (arr[mid - 1] + arr[mid]);
}

const UNLOCKED_CAROUSEL_PERIODS_SHORT = [8, 16, 24] as const;
const UNLOCKED_CAROUSEL_PERIODS_STD = [12, 24, 36, 48] as const;

/**
 * Zero-allocation 1-pass Median + MAD + Tukey Biweight robust estimator (c = 4.685).
 * Writes [est, sigma] into `outPair`. Falls back to median when MAD ≈ 0 or n < 4
 * (preserving outlier resistance for n = 3 when 1 of 4 polar rows is glare-masked).
 */
function tukeyBiweight1Pass(
  samples: Float32Array,
  offset: number,
  n: number,
  sortBuf: Float32Array,
  devBuf: Float32Array,
  outPair: Float32Array
): void {
  if (n <= 0) {
    outPair[0] = 0;
    outPair[1] = 0;
    return;
  }
  if (n === 1) {
    outPair[0] = samples[offset];
    outPair[1] = 0;
    return;
  }

  for (let i = 0; i < n; i++) {
    sortBuf[i] = samples[offset + i];
  }
  insertionSortInPlace(sortBuf, n);
  const med = medianSorted(sortBuf, n);
  if (n < 4) {
    let sigma = 0;
    if (n === 3) {
      devBuf[0] = Math.abs(sortBuf[0] - med);
      devBuf[1] = Math.abs(sortBuf[1] - med);
      devBuf[2] = Math.abs(sortBuf[2] - med);
      insertionSortInPlace(devBuf, 3);
      sigma = 1.4826 * devBuf[1];
    }
    outPair[0] = med;
    outPair[1] = sigma;
    return;
  }

  for (let i = 0; i < n; i++) {
    devBuf[i] = Math.abs(sortBuf[i] - med);
  }
  insertionSortInPlace(devBuf, n);
  const mad = medianSorted(devBuf, n);
  const sigma = 1.4826 * mad;
  if (sigma < 1e-5) {
    outPair[0] = med;
    outPair[1] = 0;
    return;
  }

  // 1-step Tukey biweight (c = 4.685)
  const invC = 1 / (4.685 * sigma);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const x = sortBuf[i];
    const u = (x - med) * invC;
    if (Math.abs(u) < 1) {
      const t = 1 - u * u;
      const w = t * t;
      num += w * x;
      den += w;
    }
  }
  outPair[0] = den > 1e-9 ? num / den : med;
  outPair[1] = sigma;
}

function buildPilotTemplate(): Float32Array {
  const tmpl = new Float32Array(PILOT_BINS);
  // Outer Ring 2 has 20 sectors (18° = 6.0 bins wide at 120 bins); bins are centered at (bin + 0.5)
  const halfBins = PILOT_BINS * 0.5;
  for (const deg of PILOT_ANGLES_DEG) {
    const centerF = (deg / 360) * PILOT_BINS - 0.5;
    const centerBin = Math.round(centerF);
    for (let offset = -3; offset <= 3; offset++) {
      const bin = ((centerBin + offset) % PILOT_BINS + PILOT_BINS) % PILOT_BINS;
      let d = bin - centerF;
      if (d > halfBins) d -= PILOT_BINS;
      else if (d < -halfBins) d += PILOT_BINS;
      const w = Math.max(0, 1 - Math.abs(d) / 3.0);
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

/**
 * Evaluate background-relative blue-cloud ink weight at a single pixel.
 * Invariant to heavy Night Shift, warm tungsten AWB, and warm ambient glass veils,
 * while rejecting both hard-clipped and soft non-clipped specular glare.
 */
function evalPixelInkWeight(
  r: number,
  g: number,
  b: number,
  bgR: number,
  bgG: number,
  bgB: number,
  bgLum: number,
  isDarkBg: boolean,
  forSignal = false
): number {
  const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
  const chroma = maxC - minC;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;

  // Reject hard-clipped white glare (signal sampling uses relaxed cut so mild veil retains carrier)
  if (forSignal) {
    if ((lum > 242 && chroma < 10) || minC > 242) return 0;
  } else {
    if ((lum > 240 && chroma < 26) || minC > 238) return 0;
  }

  const minRawW = forSignal ? 2 : 5;
  if (!isDarkBg) {
    // Reject soft non-clipped desaturated glare on Light Mode
    if (forSignal) {
      if (lum > Math.max(232, bgLum * 0.95) && chroma < 12) return 0;
    } else {
      if (lum > Math.max(210, bgLum * 0.90) && chroma < 22) return 0;
    }
    const dR = bgR - r;
    const dG = bgG - g;
    const dB = bgB - b;
    // Blue cloud absorbs R (and moderately G) relative to warm/neutral background, regardless of AWB
    const rawW = Math.max(dR - dB, 0.75 * dR + 0.25 * dG - dB) - 9;
    if (rawW <= minRawW) return 0;
    return rawW < 20 ? rawW : 20;
  } else {
    if (lum < (forSignal ? 9 : 10)) return 0;
    const dR = r - bgR;
    const dG = g - bgG;
    const dB = b - bgB;
    const rawW = Math.max(dB - 0.55 * dR, 0.65 * dB + 0.35 * dG - 0.55 * dR) - 9;
    if (rawW <= minRawW) return 0;
    return rawW < 20 ? rawW : 20;
  }
}

/**
 * Phase 2 Night-Shift-Invariant & Soft-Glare-Resistant Orb Ellipse Detector.
 *
 * 1. Estimates ROI perimeter background `(bgR, bgG, bgB)` via border median.
 * 2. Computes coarse saturated moments using background-relative chromatic contrast.
 * 3. Casts 36 inward boundary rays to locate the true outer rim and refines `(cx, cy, a, b)`
 *    via median opposite-ray midpoints, eliminating centroid shift caused by localized glare holes.
 */
export function fitOrbEllipse(rgba: Uint8ClampedArray, size = ROI_SIZE): OrbEllipse {
  // 1. Estimate perimeter background color via median (robust to partial edge glare)
  let bgN = 0;
  const margin = 2;
  const step = Math.max(2, Math.floor(size / 32));
  for (let i = margin; i < size - margin && bgN + 4 <= BG_SCRATCH_CAP; i += step) {
    const idx0 = (margin * size + i) * 4;
    bgRScratch[bgN] = rgba[idx0];
    bgGScratch[bgN] = rgba[idx0 + 1];
    bgBScratch[bgN] = rgba[idx0 + 2];
    bgN++;

    const idx1 = ((size - 1 - margin) * size + i) * 4;
    bgRScratch[bgN] = rgba[idx1];
    bgGScratch[bgN] = rgba[idx1 + 1];
    bgBScratch[bgN] = rgba[idx1 + 2];
    bgN++;

    const idx2 = (i * size + margin) * 4;
    bgRScratch[bgN] = rgba[idx2];
    bgGScratch[bgN] = rgba[idx2 + 1];
    bgBScratch[bgN] = rgba[idx2 + 2];
    bgN++;

    const idx3 = (i * size + (size - 1 - margin)) * 4;
    bgRScratch[bgN] = rgba[idx3];
    bgGScratch[bgN] = rgba[idx3 + 1];
    bgBScratch[bgN] = rgba[idx3 + 2];
    bgN++;
  }
  insertionSortInPlace(bgRScratch, bgN);
  insertionSortInPlace(bgGScratch, bgN);
  insertionSortInPlace(bgBScratch, bgN);
  const bgR = bgN > 0 ? medianSorted(bgRScratch, bgN) : 255;
  const bgG = bgN > 0 ? medianSorted(bgGScratch, bgN) : 255;
  const bgB = bgN > 0 ? medianSorted(bgBScratch, bgN) : 255;
  const bgLum = 0.2126 * bgR + 0.7152 * bgG + 0.0722 * bgB;
  const isDarkBg = bgLum < 85;

  // 2. Coarse saturated moments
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
      const w = evalPixelInkWeight(
        rgba[idx],
        rgba[idx + 1],
        rgba[idx + 2],
        bgR,
        bgG,
        bgB,
        bgLum,
        isDarkBg
      );
      if (w <= 0) continue;

      sumW += w;
      sumX += w * x;
      sumY += w * y;
      sumXX += w * x * x;
      sumYY += w * y * y;
      sumXY += w * x * y;
    }
  }

  if (sumW < 700) {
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
      bgLum,
      bgR,
      bgG,
      bgB,
    };
  }

  let cx = sumX / sumW;
  let cy = sumY / sumW;
  const cxx = Math.max(1, sumXX / sumW - cx * cx);
  const cyy = Math.max(1, sumYY / sumW - cy * cy);
  const cxy = sumXY / sumW - cx * cy;

  const trace = cxx + cyy;
  const diff = cxx - cyy;
  const disc = Math.sqrt(diff * diff + 4 * cxy * cxy);
  const lambda1 = Math.max(1, 0.5 * (trace + disc));
  const lambda2 = Math.max(1, 0.5 * (trace - disc));

  const scale = 2.02;
  let a = Math.min(size * 0.49, scale * Math.sqrt(lambda1));
  let b = Math.min(size * 0.49, scale * Math.sqrt(lambda2));
  let phi = 0.5 * Math.atan2(2 * cxy, cxx - cyy);

  // 3. Outer-rim refinement (eliminates centroid pull from large localized specular glare holes)
  const rSearchMax = Math.min(size * 0.49, Math.max(a, b) * 1.45 + 6);
  const rSearchMin = Math.max(6, Math.min(a, b) * 0.35);
  rimValid.fill(0);

  for (let k = 0; k < RIM_RAYS; k++) {
    const ang = (k / RIM_RAYS) * 2 * Math.PI;
    const ux = Math.cos(ang);
    const uy = Math.sin(ang);

    // Scan inward from outside the orb to find the first 2 consecutive valid orb pixels
    let streak = 0;
    let hitR = -1;
    for (let r = rSearchMax; r >= rSearchMin; r -= 1.0) {
      const px = Math.round(cx + ux * r);
      const py = Math.round(cy + uy * r);
      if (px < 1 || px >= size - 1 || py < 1 || py >= size - 1) {
        streak = 0;
        continue;
      }
      const idx = (py * size + px) * 4;
      const w = evalPixelInkWeight(
        rgba[idx],
        rgba[idx + 1],
        rgba[idx + 2],
        bgR,
        bgG,
        bgB,
        bgLum,
        isDarkBg
      );
      if (w > 0) {
        streak++;
        if (streak === 2) {
          hitR = r + 1.0;
          break;
        }
      } else {
        streak = 0;
      }
    }

    if (hitR > 0) {
      rimX[k] = cx + ux * hitR;
      rimY[k] = cy + uy * hitR;
      rimValid[k] = 1;
    }
  }

  // Stage A: Halir & Flusser (1998) direct conic fit + 5-iteration Sampson-distance IRLS
  // (immune to localized glare holes even under 35°+ perspective tilt)
  if (fitEllipseHalirFlusserIrls(rimX, rimY, rimValid, RIM_RAYS, size, hfOutScratch)) {
    cx = hfOutScratch[HF_OUT_CX];
    cy = hfOutScratch[HF_OUT_CY];
    a = Math.min(size * 0.49, hfOutScratch[HF_OUT_A]);
    b = Math.min(size * 0.49, hfOutScratch[HF_OUT_B]);
    phi = hfOutScratch[HF_OUT_PHI];
  }

  const aspectRatio = b / Math.max(1, a);

  return {
    valid: a >= size * 0.16 && b >= size * 0.12,
    cx,
    cy,
    a,
    b,
    phi,
    aspectRatio,
    tiltWarning: aspectRatio < 0.72,
    inkStrength: sumW / ((size * size) / 4),
    bgLum,
    bgR,
    bgG,
    bgB,
  };
}

/**
 * Orthogonal Pilot/Data Real-Time CV & DBPSK Differential Decoder (v5.0 Phase 4).
 *
 * - Zero-GC memory model: all ring buffers, robust-estimator scratch arrays, and PLL/RS
 *   working buffers are preallocated once at construction.
 * - 1-pass Median + MAD + Tukey biweight per angular bin rejects specular glare and sand
 *   grain outliers while scaling reliability weights by valid-pixel ratio and 1 / (sigma^2 + eps).
 * - Accepts either full 128×128 RGBA ROIs (`processFrame`) or GPU 72×12 polar-unwarp FBO
 *   buffers (`processPolarFrame`).
 */
export class ParticleCloudDecoder {
  private readonly slotDurationMs: number;
  private readonly assembler = new CarouselAssembler();
  private readonly rotationPowerEma = new Float32Array(PILOT_BINS);

  // Preallocated circular pool for buffered frames (zero per-frame allocations)
  private readonly framePool: BufferedFrame[] = [];
  private frameHead = 0;
  private frameCount = 0;

  // Preallocated per-bin robust estimator scratch
  private readonly binSamples = new Float32Array(3 * PILOT_BINS * MAX_SAMPLES_PER_BIN);
  private readonly binValidCounts = new Int32Array(3 * PILOT_BINS);
  private readonly binTotalCounts = new Int32Array(3 * PILOT_BINS);
  private readonly sortScratch = new Float32Array(MAX_SAMPLES_PER_BIN);
  private readonly devScratch = new Float32Array(MAX_SAMPLES_PER_BIN);
  private readonly tukeyOut = new Float32Array(2);
  private lastProcessedTimeMs = -Infinity;

  // Phase 3 decoupled trackers & rolling-shutter compensator
  private readonly geomTracker = new GeometryKalmanTracker();
  private readonly pllTracker: PhaseWrappedPll;
  private readonly rsComp = new RollingShutterCompensator();
  private readonly pllStepOut = new Float32Array(2);
  private readonly trueCtrOut = new Float64Array(2);
  private readonly pilotEvalOut = new Float64Array(4); // [bestShift, bestAbsDot, snr, sumSq]
  private readonly projGridEma = new Float32Array(PROJ_GRID_DELTAS.length);

  // Preallocated 3-ring temporal accumulation scratch (enables Stage-B projective search across rings)
  private readonly q0All: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly q1All: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly q0AllW: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly q1AllW: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly pilotReAll: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly pilotImAll: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly pilotDcAll: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly pilotWAll: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly pilotValidAll: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly binYFrac: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly binCosSkew: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly binSinSkew: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly candDots = new Float32Array(PILOT_BINS);
  private readonly candDotsRe = new Float32Array(PILOT_BINS);
  private readonly candDotsIm = new Float32Array(PILOT_BINS);
  private readonly warpedPilotRe = new Float32Array(PILOT_BINS);
  private readonly warpedPilotIm = new Float32Array(PILOT_BINS);
  private readonly warpedPilotW = new Float32Array(PILOT_BINS);
  private readonly pilotRe2 = new Float32Array(PILOT_BINS * 2);
  private readonly pilotIm2 = new Float32Array(PILOT_BINS * 2);
  private readonly pilotW2 = new Float32Array(PILOT_BINS * 2);

  private readonly pilotDiff = new Float32Array(PILOT_BINS);
  private readonly rawDots = new Float32Array(PILOT_BINS);
  private readonly rawDotsRe = new Float32Array(PILOT_BINS);
  private readonly rawDotsIm = new Float32Array(PILOT_BINS);
  private readonly currRingMean: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly prevRingMean: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly dataRingWeights: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];

  private readonly zoneCurr = new Float32Array(TOTAL_ZONES);
  private readonly zonePrev = new Float32Array(TOTAL_ZONES);
  private readonly zoneDiffs = new Float32Array(TOTAL_ZONES);
  private readonly zoneWeightSums = new Float32Array(TOTAL_ZONES);
  private readonly zoneTotalBins = new Float32Array(TOTAL_ZONES);
  private readonly prevZoneDiffs = new Float32Array(TOTAL_ZONES);
  private readonly emptyDiff = new Float32Array(TOTAL_ZONES);
  private readonly emptyPilot = new Float32Array(PILOT_BINS);

  // Pilot-only AWB DC offset & carrier amplitude EMAs + per-zone sliding min/max DC tracker
  // (cancels radial density gradient across Rings 0/1/2, Night Shift AWB, and spatially-varying glare)
  private pilotDcEma = 0;
  private pilotDcInitialized = false;
  private pilotAmpEma = 0.05;
  private lastRawPilotDc = 0;
  private lastRawPilotAmp = 0;
  private lastValidPilots = 0;
  private lastOnesRatio = 0;
  private readonly ringStatsOut: [RingDiagStats, RingDiagStats, RingDiagStats] = [
    { ring: 0, zones: 4, meanAbsLlr: 0, meanDiffMag: 0, meanValidRatio: 0, onesRatio: 0, biasScale: 1 },
    { ring: 1, zones: 12, meanAbsLlr: 0, meanDiffMag: 0, meanValidRatio: 0, onesRatio: 0, biasScale: 1 },
    { ring: 2, zones: 16, meanAbsLlr: 0, meanDiffMag: 0, meanValidRatio: 0, onesRatio: 0, biasScale: 1 },
  ];
  private readonly zoneMaxEma = new Float32Array(TOTAL_ZONES);
  private readonly zoneExtInit = new Uint8Array(TOTAL_ZONES);
  private readonly ringAmpEma = new Float32Array(3);
  private readonly ringAmpInit = new Uint8Array(3);
  private readonly ringBiasScale = new Float32Array([1, 1, 1]);
  private readonly ringOnesEma = new Float32Array([0.5, 0.5, 0.5]);
  private readonly ringOnesSlots = new Uint16Array(3);
  private readonly ringActiveCounts = new Uint8Array(3);
  private readonly dataDiffMag = new Float32Array(DATA_ZONES);
  private readonly dataValidRatio = new Float32Array(DATA_ZONES);
  private readonly dataGlareScale = new Float32Array(DATA_ZONES);


  private readonly softSlotPool: Float32Array[] = [];
  private readonly softSlotWeights = new Float32Array(MAX_SOFT_SLOT_RING);
  private softSlotCount = 0;
  private softSlotHead = 0;
  private frameDtEmaMs = 33.33;
  private readonly avgSoft256 = new Float32Array(RS_PROFILE_SHORT.n * 8);
  private readonly avgSoft384 = new Float32Array(RS_PROFILE_STANDARD.n * 8);
  private readonly bothProfiles = [RS_PROFILE_SHORT, RS_PROFILE_STANDARD] as const;
  private readonly singleProfileScratch = [RS_PROFILE_SHORT];

  private lockedThetaRad = 0;
  private pilotLocked = false;
  private rotJumpStreak = 0;
  private rotJumpTargetRad = 0;
  private invalidEllipseStreak = 0;
  private invalidEllipseCount = 0;
  private lockAcquireStreak = 0;
  private lockAcquireThetaRad = 0;
  private tiltWarnStreak = 0;
  private hasPriorLock = false;
  private lowSnrStreak = 0;
  private rotDisagreeStreak = 0;

  constructor(slotDurationMs = DEFAULT_SLOT_DURATION_MS) {
    this.slotDurationMs = slotDurationMs;
    this.pllTracker = new PhaseWrappedPll(slotDurationMs);
    for (let i = 0; i < MAX_FRAME_BUFFER; i++) {
      this.framePool.push({
        timeMs: 0,
        ringSignals: [
          new Float32Array(PILOT_BINS),
          new Float32Array(PILOT_BINS),
          new Float32Array(PILOT_BINS),
        ],
        ringWeights: [
          new Float32Array(PILOT_BINS),
          new Float32Array(PILOT_BINS),
          new Float32Array(PILOT_BINS),
        ],
      });
    }
    for (let i = 0; i < MAX_SOFT_SLOT_RING; i++) {
      this.softSlotPool.push(new Float32Array(DATA_ZONES));
    }
  }

  reset(): void {
    this.frameHead = 0;
    this.frameCount = 0;
    this.assembler.reset();
    this.rotationPowerEma.fill(0);
    this.prevZoneDiffs.fill(0);
    this.softSlotCount = 0;
    this.softSlotHead = 0;
    this.softSlotWeights.fill(1);
    this.frameDtEmaMs = 33.33;
    this.lockedThetaRad = 0;
    this.pilotLocked = false;
    this.rotJumpStreak = 0;
    this.rotJumpTargetRad = 0;
    this.invalidEllipseStreak = 0;
    this.invalidEllipseCount = 0;
    this.lockAcquireStreak = 0;
    this.lockAcquireThetaRad = 0;
    this.tiltWarnStreak = 0;
    this.hasPriorLock = false;
    this.lowSnrStreak = 0;
    this.rotDisagreeStreak = 0;
    this.lastProcessedTimeMs = -Infinity;
    this.geomTracker.reset();
    this.pllTracker.reset();
    this.rsComp.reset();
    this.projGridEma.fill(0);
    this.pilotDcEma = 0;
    this.pilotDcInitialized = false;
    this.pilotAmpEma = 0.05;
    this.lastValidPilots = 0;
    this.zoneMaxEma.fill(0);
    this.zoneExtInit.fill(0);
    this.ringAmpEma.fill(0);
    this.ringAmpInit.fill(0);
    this.ringBiasScale.fill(1);
    this.ringOnesEma.fill(0.5);
    this.ringOnesSlots.fill(0);
    this.ringActiveCounts.fill(0);
  }

  private allocFrameSlot(timeMs: number): BufferedFrame {
    const idx = (this.frameHead + this.frameCount) % MAX_FRAME_BUFFER;
    if (this.frameCount === MAX_FRAME_BUFFER) {
      this.frameHead = (this.frameHead + 1) % MAX_FRAME_BUFFER;
    } else {
      this.frameCount++;
    }
    const slot = this.framePool[idx];
    slot.timeMs = timeMs;
    return slot;
  }

  /**
   * Sample a 128×128 RGBA ROI into the preallocated ring frame using 1-pass Median + MAD + Tukey.
   */
  private sampleUnwarpedRingsRobust(
    rgba: Uint8ClampedArray,
    size: number,
    e: OrbEllipse,
    outFrame: BufferedFrame
  ): void {
    this.binValidCounts.fill(0);
    this.binTotalCounts.fill(0);

    const c = Math.cos(e.phi);
    const s = Math.sin(e.phi);
    const invA = 1 / Math.max(1, e.a);
    const invB = 1 / Math.max(1, e.b);
    const projK = Math.max(-0.5, Math.min(0.5, e.projK ?? 0));
    const hasProj = Math.abs(projK) > 1e-4;
    const s1k2 = hasProj ? Math.sqrt(Math.max(1e-6, 1 - projK * projK)) : 1.0;

    const rad = Math.ceil(Math.max(e.a, e.b)) + 1;
    const x0 = Math.max(0, Math.floor(e.cx - rad));
    const x1 = Math.min(size - 1, Math.ceil(e.cx + rad));
    const y0 = Math.max(0, Math.floor(e.cy - rad));
    const y1 = Math.min(size - 1, Math.ceil(e.cy + rad));

    const r0Min = Math.max(0.08, RING_SPECS[0].rMin + 0.03);
    const r0Max = RING_SPECS[0].rMax - 0.03;
    const r1Min = RING_SPECS[1].rMin + 0.03;
    const r1Max = RING_SPECS[1].rMax - 0.03;
    const r2Min = RING_SPECS[2].rMin + 0.03;
    const r2Max = RING_SPECS[2].rMax - 0.03;
    const binScale = PILOT_BINS / (2 * Math.PI);

    const bgLum = e.bgLum ?? 220;
    const bgR = e.bgR ?? bgLum;
    const bgG = e.bgG ?? bgLum;
    const bgB = e.bgB ?? bgLum;
    const isDarkBg = bgLum < 85;

    for (let py = y0; py <= y1; py++) {
      const dy = py - e.cy;
      const rowOff = py * size * 4;
      for (let px = x0; px <= x1; px++) {
        const dx = px - e.cx;
        // Map into ellipse principal frame (xe, ye), apply inverse projective boost, rotate back to disk (u, v)
        const xe = (c * dx + s * dy) * invA;
        const ye = (-s * dx + c * dy) * invB;
        let uD = xe;
        let vD = ye;
        if (hasProj) {
          const invDen = 1 / Math.max(0.2, 1 + projK * ye);
          uD = s1k2 * xe * invDen;
          vD = (ye + projK) * invDen;
        }
        const u = c * uD - s * vD;
        const v = s * uD + c * vD;
        const r2 = u * u + v * v;
        if (r2 < r0Min * r0Min || r2 > r2Max * r2Max) continue;

        const r = Math.sqrt(r2);
        let rIdx = -1;
        if (r >= r0Min && r <= r0Max) rIdx = 0;
        else if (r >= r1Min && r <= r1Max) rIdx = 1;
        else if (r >= r2Min && r <= r2Max) rIdx = 2;
        if (rIdx === -1) continue;

        let ang = Math.atan2(v, u);
        if (ang < 0) ang += 2 * Math.PI;
        const bin = Math.floor(ang * binScale) % PILOT_BINS;
        const flatBin = rIdx * PILOT_BINS + bin;
        this.binTotalCounts[flatBin]++;

        const idx = rowOff + px * 4;
        const rC = rgba[idx];
        const gC = rgba[idx + 1];
        const bC = rgba[idx + 2];

        // Reject hard-clipped glare, near-white glare cores, and unmodulated background gaps
        // using relaxed signal-sampling thresholds so mild specular veil retains carrier signal
        if (evalPixelInkWeight(rC, gC, bC, bgR, bgG, bgB, bgLum, isDarkBg, true) <= 0) continue;

        // B-free exposure-invariant opponent chroma (2.20x-2.93x carrier gain on v5.0 Apple colors, matches glUnwarp.ts)
        const denom = Math.max(72, rC + gC + 0.35 * bC);
        const chromaSig = Math.max(-1, Math.min(1, (rC - gC) / denom));

        const cnt = this.binValidCounts[flatBin];
        if (cnt < MAX_SAMPLES_PER_BIN) {
          this.binSamples[flatBin * MAX_SAMPLES_PER_BIN + cnt] = chromaSig;
          this.binValidCounts[flatBin] = cnt + 1;
        }
      }
    }

    for (let rIdx = 0; rIdx < 3; rIdx++) {
      const sigOut = outFrame.ringSignals[rIdx];
      const wOut = outFrame.ringWeights[rIdx];
      for (let bin = 0; bin < PILOT_BINS; bin++) {
        const flatBin = rIdx * PILOT_BINS + bin;
        const validN = this.binValidCounts[flatBin];
        const totalN = this.binTotalCounts[flatBin];
        const validRatio = totalN > 0 ? validN / totalN : 0;

        // Allow sparse powdery Ring-2 bins (>=2 pure-ink pixels or >=12% ink) while dropping glare holes
        if (validN === 0 || (validN < 2 && validRatio < 0.12)) {
          sigOut[bin] = 0;
          wOut[bin] = 0;
        } else {
          tukeyBiweight1Pass(
            this.binSamples,
            flatBin * MAX_SAMPLES_PER_BIN,
            validN,
            this.sortScratch,
            this.devScratch,
            this.tukeyOut
          );
          const est = this.tukeyOut[0];
          const sigma = this.tukeyOut[1];
          sigOut[bin] = est;
          // Reliability weight: scales with valid pixel fraction and inverse robust variance (k=40 avoids over-penalizing Ring-0 caustic contrast)
          wOut[bin] = validRatio / (1 + sigma * sigma * 40);
        }
      }
    }
  }

  /**
   * Unpack a GPU 120×12 RGBA8 polar-unwarp FBO buffer into the preallocated ring frame
   * using the same 1-pass Median + MAD + Tukey estimator.
   */
  private unpackPolarFrameRobust(polarRgba: Uint8ClampedArray, outFrame: BufferedFrame): void {
    const rowsPerRing = POLAR_HEIGHT / 3; // 4 radial samples per ring
    for (let rIdx = 0; rIdx < 3; rIdx++) {
      const sigOut = outFrame.ringSignals[rIdx];
      const wOut = outFrame.ringWeights[rIdx];
      const rowStart = rIdx * rowsPerRing;

      for (let bin = 0; bin < POLAR_WIDTH; bin++) {
        let validN = 0;
        for (let dr = 0; dr < rowsPerRing; dr++) {
          const idx = ((rowStart + dr) * POLAR_WIDTH + bin) * 4;
          if (polarRgba[idx + 3] < 128) continue;
          const u16 = polarRgba[idx] * 256 + polarRgba[idx + 1];
          const sig = (u16 / 65535) * 2 - 1;
          this.binSamples[validN++] = sig;
        }

        const validRatio = validN / rowsPerRing;
        // Preserve sparse Ring-2 bins even if only 1 of 4 polar rows contains pure blue ink
        if (validN === 0) {
          sigOut[bin] = 0;
          wOut[bin] = 0;
        } else {
          tukeyBiweight1Pass(
            this.binSamples,
            0,
            validN,
            this.sortScratch,
            this.devScratch,
            this.tukeyOut
          );
          const est = this.tukeyOut[0];
          const sigma = this.tukeyOut[1];
          sigOut[bin] = est;
          wOut[bin] = validRatio / (1 + sigma * sigma * 40);
        }
      }
    }
  }

  private computeOtsu1D(buf: Float32Array, count: number, refAmp: number): number {
    if (count < 8) return -1;
    insertionSortInPlace(buf, count);
    let totalSum = 0;
    for (let k = 0; k < count; k++) totalSum += buf[k];

    let bestVar = -1;
    let bestK = -1;
    let bestMeanLo = 0;
    let bestMeanHi = 0;
    let sumLo = 0;
    const minClass = 2;
    for (let k = 0; k < count - minClass; k++) {
      sumLo += buf[k];
      const nLo = k + 1;
      if (nLo < minClass) continue;
      const nHi = count - nLo;
      const meanLo = sumLo / nLo;
      const meanHi = (totalSum - sumLo) / nHi;
      const diff = meanHi - meanLo;
      const betweenVar = nLo * nHi * diff * diff;
      if (betweenVar > bestVar) {
        bestVar = betweenVar;
        bestK = k;
        bestMeanLo = meanLo;
        bestMeanHi = meanHi;
      }
    }
    if (bestK >= 0 && bestMeanHi > refAmp * 0.35 && bestMeanHi > bestMeanLo * 1.55) {
      return 0.5 * (bestMeanLo + bestMeanHi);
    }
    return -1;
  }

  private poolBinsToZonesZeroGc(
    theta0Rad: number,
    deltaK = 0,
    cosPhi = 1,
    sinPhi = 0
  ): void {
    this.zoneCurr.fill(0);
    this.zonePrev.fill(0);
    this.zoneDiffs.fill(0);
    this.zoneWeightSums.fill(0);
    this.zoneTotalBins.fill(0);

    const hasResidualProj = Math.abs(deltaK) >= 0.04;
    const s1k2 = hasResidualProj ? Math.sqrt(Math.max(1e-6, 1 - deltaK * deltaK)) : 1.0;
    const binScale = PILOT_BINS / (2 * Math.PI);
    const r0Max = RING_SPECS[0].rMax;
    const r1Max = RING_SPECS[1].rMax;
    const r2Max = RING_SPECS[2].rMax;

    for (let rIdx = 0; rIdx < 3; rIdx++) {
      const spec = RING_SPECS[rIdx];
      const rMid = 0.5 * (spec.rMin + spec.rMax);
      for (let bin = 0; bin < PILOT_BINS; bin++) {
        const u = rMid * BIN_COS[bin];
        const v = rMid * BIN_SIN[bin];
        // Angular guard (0.10) balances Ring-2 sector bin retention against cross-sector bleed at 35° tilt
        const zIdx = sampleZoneIndex(u, v, theta0Rad, 0.10);
        if (zIdx < 0) continue;

        this.zoneTotalBins[zIdx] += 1;

        let srcRing = rIdx;
        let srcBin = bin;
        if (hasResidualProj) {
          const uD = cosPhi * u + sinPhi * v;
          const vD = -sinPhi * u + cosPhi * v;
          const invDen = 1 / Math.max(0.2, 1 - deltaK * vD);
          const xe = s1k2 * uD * invDen;
          const ye = (vD - deltaK) * invDen;
          const uW = cosPhi * xe - sinPhi * ye;
          const vW = sinPhi * xe + cosPhi * ye;
          const rW = Math.hypot(uW, vW);
          if (rW < r0Max) srcRing = 0;
          else if (rW < r1Max) srcRing = 1;
          else if (rW <= r2Max) srcRing = 2;
          else continue;
          let angW = Math.atan2(vW, uW);
          if (angW < 0) angW += 2 * Math.PI;
          srcBin = Math.floor(angW * binScale) % PILOT_BINS;
        }

        const w = this.dataRingWeights[srcRing][srcBin];
        if (w > 0) {
          this.zoneCurr[zIdx] += this.currRingMean[srcRing][srcBin] * w;
          this.zonePrev[zIdx] += this.prevRingMean[srcRing][srcBin] * w;
          this.zoneWeightSums[zIdx] += w;
        }
      }
    }

    // 1. Pilot-only AWB DC offset & carrier amplitude estimation from the 4 balanced outer pilots
    let dcSum = 0;
    let ampSum = 0;
    let validPilots = 0;
    for (let i = 0; i < PILOT_ZONE_LIST.length; i++) {
      const z = PILOT_ZONE_LIST[i].id;
      const total = this.zoneTotalBins[z];
      const wSum = this.zoneWeightSums[z];
      if (total > 0 && wSum / total >= 0.15) {
        const cMean = this.zoneCurr[z] / wSum;
        const pMean = this.zonePrev[z] / wSum;
        dcSum += 0.5 * (cMean + pMean);
        ampSum += 0.5 * Math.abs(pMean - cMean);
        validPilots++;
        this.zoneDiffs[z] = pMean - cMean;
      }
    }

    this.lastValidPilots = validPilots;
    if (validPilots > 0) {
      this.lastRawPilotDc = dcSum / validPilots;
      this.lastRawPilotAmp = ampSum / validPilots;
    }

    // Use slot-updated EMAs once initialized (prevents 60fps mid-slot triangle-wave pumping);
    // before the first slot fires, use the instantaneous pilot observation without mutating EMAs.
    const activePilotDc = this.pilotDcInitialized
      ? this.pilotDcEma
      : validPilots > 0
        ? this.lastRawPilotDc
        : this.pilotDcEma;
    const pilotAmp = Math.max(
      0.004,
      this.pilotDcInitialized
        ? this.pilotAmpEma
        : validPilots > 0
          ? Math.max(0.006, this.lastRawPilotAmp)
          : this.pilotAmpEma
    );

    // 2. 100% DC-free DBPSK differential soft-decision LLR for all 32 data zones:
    //    |currVal - prevVal| cancels local DC identically (zero radial density gradient,
    //    zero Night Shift AWB bias, zero drifting specular glare bias).
    //    bit = 1 (flip) -> |curr - prev| ≈ 2 * A_z; bit = 0 (hold) -> |curr - prev| ≈ 0.
    //    Pass 1: collect per-zone diffMag, validRatio, glareScale, and build a robust 2-class
    //    slot midpoint so real-camera 4:2:0 / PSF attenuation never collapses bit=1 flips into 0s.
    const pilotDcAbs = Math.abs(activePilotDc);
    const refAmp0 = this.ringAmpInit[0] ? Math.max(0.004, this.ringAmpEma[0]) : pilotAmp;
    const refAmp1 = this.ringAmpInit[1] ? Math.max(0.004, this.ringAmpEma[1]) : pilotAmp;
    const refAmp2 = this.ringAmpInit[2] ? Math.max(0.004, this.ringAmpEma[2]) : pilotAmp;

    let validR01Count = 0;
    let validR2Count = 0;
    for (let i = 0; i < DATA_ZONES; i++) {
      const dz = DATA_ZONE_LIST[i];
      const z = dz.id;
      const r = dz.ring;
      const total = this.zoneTotalBins[z];
      const wSum = this.zoneWeightSums[z];
      const validRatio = total > 0 ? wSum / total : 0;
      this.dataValidRatio[i] = validRatio;

      if (validRatio >= 0.12) {
        const prevVal = this.zonePrev[z] / wSum;
        const currVal = this.zoneCurr[z] / wSum;
        const diffMag = Math.abs(currVal - prevVal);
        this.dataDiffMag[i] = diffMag;

        // Glare-washout erasure: when a zone's local chroma depth collapses relative to
        // the outer pilots (even under Night Shift where |pilotDcEma|≈0.015), attenuate or
        // erase its LLR so GMD erasure RS + Chase-6 erase glared zones instead of seeing false 0s.
        let glareScale = 1.0;
        if (pilotDcAbs > 0.008) {
          const zoneDcAbs = 0.5 * (Math.abs(prevVal) + Math.abs(currVal));
          const ratio = zoneDcAbs / (pilotDcAbs * 0.35);
          if (ratio < 1.0) {
            glareScale = ratio < 0.35 ? 0.0 : ratio * ratio;
          }
        }
        this.dataGlareScale[i] = glareScale;

        if (glareScale >= 0.25) {
          if (r === 2) {
            this.devScratch[validR2Count++] = diffMag;
          } else {
            this.sortScratch[validR01Count++] = diffMag;
          }
        }
      } else {
        this.dataDiffMag[i] = 0;
        this.dataGlareScale[i] = 0;
      }
    }

    // Separate per-band 1-D Otsu thresholds: inner+mid (R0+R1: 16 zones) vs outer (R2: 16 zones).
    // Prevents higher-amplitude R0/R1 sand density from pulling Ring-2's threshold too high and biasing R2 toward 0.
    const otsuMidR01 = this.computeOtsu1D(this.sortScratch, validR01Count, 0.5 * (refAmp0 + refAmp1));
    const otsuMidR2 = this.computeOtsu1D(this.devScratch, validR2Count, refAmp2);

    let onesCount = 0;
    let activeCount = 0;
    // Reset per-ring accumulators (zero-GC)
    let r0Llr = 0, r1Llr = 0, r2Llr = 0;
    let r0Diff = 0, r1Diff = 0, r2Diff = 0;
    let r0Val = 0, r1Val = 0, r2Val = 0;
    let r0Act = 0, r1Act = 0, r2Act = 0;
    let r0One = 0, r1One = 0, r2One = 0;
    let r0Tot = 0, r1Tot = 0, r2Tot = 0;

    for (let i = 0; i < DATA_ZONES; i++) {
      const dz = DATA_ZONE_LIST[i];
      const z = dz.id;
      const r = dz.ring;
      const validRatio = this.dataValidRatio[i];
      if (r === 0) { r0Tot++; r0Val += validRatio; }
      else if (r === 1) { r1Tot++; r1Val += validRatio; }
      else { r2Tot++; r2Val += validRatio; }

      if (validRatio >= 0.12) {
        const diffMag = this.dataDiffMag[i];
        const glareScale = this.dataGlareScale[i];
        const refAmp = r === 0 ? refAmp0 : r === 1 ? refAmp1 : refAmp2;
        const bandOtsu = r === 2 ? otsuMidR2 : otsuMidR01;
        const emaHalf = this.zoneExtInit[z] ? 0.5 * this.zoneMaxEma[z] : 0.85 * refAmp;
        const rawHalf = (bandOtsu > 0 ? 0.50 * bandOtsu + 0.50 * emaHalf : emaHalf) * this.ringBiasScale[r];
        const localHalfStep = Math.max(
          refAmp * 0.28,
          Math.min(refAmp * 2.10, rawHalf)
        );
        // Dimensionless, ring-equalized DC-free envelope LLR: normalize by per-ring refAmp
        // so R0/R1/R2 share a unified scale while preserving within-ring zone reliability for Chase-7 & GMD.
        const normDenom = Math.max(refAmp, 0.004);
        const rawLlr = Math.max(-2.5, Math.min(2.5, (diffMag - localHalfStep) / normDenom));
        const llr = rawLlr * validRatio * glareScale;
        this.zoneDiffs[z] = llr;
        if (glareScale > 0) {
          activeCount++;
          const isOne = llr >= 0 ? 1 : 0;
          onesCount += isOne;
          const absLlr = Math.abs(llr);
          if (r === 0) { r0Act++; r0One += isOne; r0Llr += absLlr; r0Diff += diffMag; }
          else if (r === 1) { r1Act++; r1One += isOne; r1Llr += absLlr; r1Diff += diffMag; }
          else { r2Act++; r2One += isOne; r2Llr += absLlr; r2Diff += diffMag; }
        }
      } else {
        this.zoneDiffs[z] = 0;
      }
    }
    this.lastOnesRatio = activeCount > 0 ? onesCount / activeCount : 0;
    this.ringStatsOut[0].zones = r0Tot;
    this.ringStatsOut[0].meanAbsLlr = r0Act > 0 ? r0Llr / r0Act : 0;
    this.ringStatsOut[0].meanDiffMag = r0Act > 0 ? r0Diff / r0Act : 0;
    this.ringStatsOut[0].meanValidRatio = r0Tot > 0 ? r0Val / r0Tot : 0;
    this.ringStatsOut[0].onesRatio = r0Act > 0 ? r0One / r0Act : 0;
    this.ringStatsOut[0].biasScale = this.ringBiasScale[0];

    this.ringStatsOut[1].zones = r1Tot;
    this.ringStatsOut[1].meanAbsLlr = r1Act > 0 ? r1Llr / r1Act : 0;
    this.ringStatsOut[1].meanDiffMag = r1Act > 0 ? r1Diff / r1Act : 0;
    this.ringStatsOut[1].meanValidRatio = r1Tot > 0 ? r1Val / r1Tot : 0;
    this.ringStatsOut[1].onesRatio = r1Act > 0 ? r1One / r1Act : 0;
    this.ringStatsOut[1].biasScale = this.ringBiasScale[1];

    this.ringStatsOut[2].zones = r2Tot;
    this.ringStatsOut[2].meanAbsLlr = r2Act > 0 ? r2Llr / r2Act : 0;
    this.ringStatsOut[2].meanDiffMag = r2Act > 0 ? r2Diff / r2Act : 0;
    this.ringStatsOut[2].meanValidRatio = r2Tot > 0 ? r2Val / r2Tot : 0;
    this.ringStatsOut[2].onesRatio = r2Act > 0 ? r2One / r2Act : 0;
    this.ringStatsOut[2].biasScale = this.ringBiasScale[2];
    this.ringActiveCounts[0] = r0Act;
    this.ringActiveCounts[1] = r1Act;
    this.ringActiveCounts[2] = r2Act;
  }

  private handleEllipseLoss(): void {
    this.invalidEllipseStreak++;
    this.invalidEllipseCount++;
    this.lastValidPilots = 0;
    // Always clear pilot lock on ellipse loss so re-acquisition never resumes with a stale angle at SNR=0.
    this.pilotLocked = false;
    this.rotJumpStreak = 0;
    this.lockAcquireStreak = 0;
    this.lowSnrStreak = 0;
    this.rotDisagreeStreak = 0;
    this.tiltWarnStreak = 0;
    this.prevZoneDiffs.fill(0);
    this.pllTracker.resetCrossing();
    if (this.invalidEllipseStreak >= 2) {
      this.frameHead = 0;
      this.frameCount = 0;
      this.rotationPowerEma.fill(0);
      this.projGridEma.fill(0);
      this.pilotDcInitialized = false;
      this.zoneExtInit.fill(0);
      this.ringAmpInit.fill(0);
      this.ringBiasScale.fill(1);
      this.ringOnesEma.fill(0.5);
      this.ringOnesSlots.fill(0);
      this.ringActiveCounts.fill(0);
      this.softSlotHead = 0;
      this.softSlotCount = 0;
      this.hasPriorLock = false;
    }
  }

  /**
   * Geometry-only ROI sync for GPU polar pipeline: updates Kalman ellipse state
   * without pushing a 128×128 downscaled CPU frame into the full-res GPU signal ring buffer.
   */
  updateGeometryOnly(
    rgba: Uint8ClampedArray,
    timeMs: number,
    size = ROI_SIZE
  ): OrbEllipse {
    const rawEllipse = fitOrbEllipse(rgba, size);
    if (!rawEllipse.valid) {
      this.handleEllipseLoss();
      return rawEllipse;
    }
    this.invalidEllipseStreak = 0;
    return this.geomTracker.update(rawEllipse, timeMs);
  }

  async processFrame(
    rgba: Uint8ClampedArray,
    timeMs: number,
    size = ROI_SIZE
  ): Promise<FrameTelemetry> {
    const rawEllipse = fitOrbEllipse(rgba, size);
    if (!rawEllipse.valid) {
      this.handleEllipseLoss();
      const ellipse = rawEllipse;
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: false,
        slotFired: false,
        softSlotCount: this.softSlotCount,
        tiltWarnStreak: this.tiltWarnStreak,
        invalidEllipseCount: this.invalidEllipseCount,
        projKConfidence: this.geomTracker.getProjKConfidence(),
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    this.invalidEllipseStreak = 0;

    if (timeMs <= this.lastProcessedTimeMs) {
      return {
        ellipse: rawEllipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: this.pilotLocked,
        slotFired: false,
        softSlotCount: this.softSlotCount,
        tiltWarnStreak: this.tiltWarnStreak,
        invalidEllipseCount: this.invalidEllipseCount,
        projKConfidence: this.geomTracker.getProjKConfidence(),
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    const ellipse = this.geomTracker.update(rawEllipse, timeMs);
    const frame = this.allocFrameSlot(timeMs);
    this.sampleUnwarpedRingsRobust(rgba, size, ellipse, frame);
    return this.processBufferedFrame(ellipse, timeMs);
  }

  /**
   * Fast GPU path: decodes directly from a 120×12 RGBA8 polar-unwarp FBO buffer (5,760 B).
   */
  async processPolarFrame(
    polarRgba: Uint8ClampedArray,
    timeMs: number,
    ellipse: OrbEllipse,
    appliedKOverride?: number
  ): Promise<FrameTelemetry> {
    if (!ellipse.valid) {
      this.handleEllipseLoss();
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: false,
        slotFired: false,
        softSlotCount: this.softSlotCount,
        tiltWarnStreak: this.tiltWarnStreak,
        invalidEllipseCount: this.invalidEllipseCount,
        projKConfidence: this.geomTracker.getProjKConfidence(),
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    this.invalidEllipseStreak = 0;

    if (timeMs <= this.lastProcessedTimeMs) {
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: this.pilotLocked,
        slotFired: false,
        softSlotCount: this.softSlotCount,
        tiltWarnStreak: this.tiltWarnStreak,
        invalidEllipseCount: this.invalidEllipseCount,
        projKConfidence: this.geomTracker.getProjKConfidence(),
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    const appliedK =
      appliedKOverride !== undefined && Number.isFinite(appliedKOverride)
        ? appliedKOverride
        : Number.isFinite(ellipse.projK)
          ? ellipse.projK!
          : 0;
    const trackedEllipse = this.geomTracker.predict(ellipse, timeMs);
    if (this.geomTracker.getProjKConfidence() < 0.5) {
      trackedEllipse.projK = appliedK;
    }
    const frame = this.allocFrameSlot(timeMs);
    this.unpackPolarFrameRobust(polarRgba, frame);
    return this.processBufferedFrame(trackedEllipse, timeMs, appliedK);
  }

  /**
   * Zero-GC glare-masked circular pilot cross-correlation for a candidate residual projective boost Δk.
   * Writes 120 shift scores into `outMag`/`outRe`/`outIm` and [bestShift, bestAbsDot, snr, sumSq] into `this.pilotEvalOut`.
   */
  private evalPilotForDeltaK(
    deltaK: number,
    cosPhi: number,
    sinPhi: number,
    outMag: Float32Array,
    outRe: Float32Array,
    outIm: Float32Array
  ): void {
    let reSrc: Float32Array;
    let imSrc: Float32Array;
    let validSrc: Float32Array;
    let validCount = 0;

    if (Math.abs(deltaK) < 1e-4) {
      reSrc = this.pilotReAll[PILOT_RING_INDEX];
      imSrc = this.pilotImAll[PILOT_RING_INDEX];
      validSrc = this.pilotValidAll[PILOT_RING_INDEX];
      for (let i = 0; i < PILOT_BINS; i++) {
        if (validSrc[i] > 0) validCount++;
      }
    } else {
      const s1k2 = Math.sqrt(Math.max(1e-6, 1 - deltaK * deltaK));
      const pilotSpec = RING_SPECS[PILOT_RING_INDEX];
      const rP = 0.5 * (pilotSpec.rMin + pilotSpec.rMax);
      const binScale = PILOT_BINS / (2 * Math.PI);
      reSrc = this.warpedPilotRe;
      imSrc = this.warpedPilotIm;
      validSrc = this.warpedPilotW;

      for (let bin = 0; bin < PILOT_BINS; bin++) {
        const u = rP * BIN_COS[bin];
        const v = rP * BIN_SIN[bin];
        const uD = cosPhi * u + sinPhi * v;
        const vD = -sinPhi * u + cosPhi * v;
        const invDen = 1 / Math.max(0.2, 1 - deltaK * vD);
        const xe = s1k2 * uD * invDen;
        const ye = (vD - deltaK) * invDen;
        const uW = cosPhi * xe - sinPhi * ye;
        const vW = sinPhi * xe + cosPhi * ye;
        const rW = Math.hypot(uW, vW);

        let rIdx = -1;
        if (rW >= 0.06 && rW < RING_SPECS[0].rMax) rIdx = 0;
        else if (rW >= RING_SPECS[0].rMax && rW < RING_SPECS[1].rMax) rIdx = 1;
        else if (rW >= RING_SPECS[1].rMax && rW <= RING_SPECS[2].rMax + 0.02) rIdx = 2;

        if (rIdx === -1) {
          reSrc[bin] = 0;
          imSrc[bin] = 0;
          validSrc[bin] = 0;
          continue;
        }
        let angW = Math.atan2(vW, uW);
        if (angW < 0) angW += 2 * Math.PI;
        const binW = Math.floor(angW * binScale) % PILOT_BINS;
        const w = this.pilotValidAll[rIdx][binW];
        if (w > 0) {
          reSrc[bin] = this.pilotReAll[rIdx][binW];
          imSrc[bin] = this.pilotImAll[rIdx][binW];
          validSrc[bin] = 1.0;
          validCount++;
        } else {
          reSrc[bin] = 0;
          imSrc[bin] = 0;
          validSrc[bin] = 0;
        }
      }
    }

    // Populate doubled circular buffer so the 120×120 correlation loop avoids modulo arithmetic
    const re2 = this.pilotRe2;
    const im2 = this.pilotIm2;
    const w2 = this.pilotW2;
    for (let i = 0; i < PILOT_BINS; i++) {
      const rv = reSrc[i];
      const iv = imSrc[i];
      const wv = validSrc[i];
      re2[i] = rv;
      re2[i + PILOT_BINS] = rv;
      im2[i] = iv;
      im2[i + PILOT_BINS] = iv;
      w2[i] = wv;
      w2[i + PILOT_BINS] = wv;
    }

    let sumSq = 0;
    let bestShift = 0;
    let bestMag = 0;
    const isFullPilot = validCount === PILOT_BINS;
    const hasEnoughPilot = validCount >= Math.floor(PILOT_BINS / 3);

    for (let shift = 0; shift < PILOT_BINS; shift++) {
      let dRe = 0;
      let dIm = 0;
      if (isFullPilot) {
        for (let i = 0; i < PILOT_BINS; i++) {
          const idx = shift + i;
          const t = PILOT_TEMPLATE[i];
          dRe += re2[idx] * t;
          dIm += im2[idx] * t;
        }
      } else if (hasEnoughPilot) {
        let sumT = 0;
        let sumW = 0;
        for (let i = 0; i < PILOT_BINS; i++) {
          const w = w2[shift + i];
          if (w > 0) {
            sumT += PILOT_TEMPLATE[i];
            sumW += w;
          }
        }
        const meanT = sumW > 0 ? sumT / sumW : 0;
        let normT2 = 0;
        for (let i = 0; i < PILOT_BINS; i++) {
          const idx = shift + i;
          const w = w2[idx];
          if (w > 0) {
            const tc = PILOT_TEMPLATE[i] - meanT;
            dRe += re2[idx] * tc;
            dIm += im2[idx] * tc;
            normT2 += tc * tc;
          }
        }
        if (normT2 > 0.25) {
          dRe /= normT2;
          dIm /= normT2;
        } else {
          dRe = 0;
          dIm = 0;
        }
      }
      const mag = Math.hypot(dRe, dIm);
      outRe[shift] = dRe;
      outIm[shift] = dIm;
      outMag[shift] = mag;
      sumSq += mag * mag;
      if (mag > bestMag) {
        bestMag = mag;
        bestShift = shift;
      }
    }

    const rms = Math.sqrt(sumSq / PILOT_BINS) + 1e-6;
    const snr = bestMag / rms;
    this.pilotEvalOut[0] = bestShift;
    this.pilotEvalOut[1] = bestMag;
    this.pilotEvalOut[2] = snr;
    this.pilotEvalOut[3] = sumSq;
  }

  private async processBufferedFrame(
    ellipse: OrbEllipse,
    timeMs: number,
    appliedKOverride?: number
  ): Promise<FrameTelemetry> {
    const prevFrameMs = this.lastProcessedTimeMs;
    const frameDtMs = prevFrameMs > -1e8 ? Math.max(8, Math.min(80, timeMs - prevFrameMs)) : 33.33;
    this.frameDtEmaMs = prevFrameMs > -1e8 ? 0.85 * this.frameDtEmaMs + 0.15 * frameDtMs : frameDtMs;
    this.lastProcessedTimeMs = timeMs;
    this.rsComp.observeFrameTime(timeMs);

    // Defer initial pilot/projK acquisition while severely tilted or cropped (AR < 0.72),
    // e.g. partial orb slivers while raising the phone, keeping signal buffers clean until framed.
    if (!this.pilotLocked && ellipse.tiltWarning) {
      this.tiltWarnStreak++;
      this.lockAcquireStreak = 0;
      if (this.tiltWarnStreak >= 3) {
        this.frameHead = 0;
        this.frameCount = 0;
        this.rotationPowerEma.fill(0);
        this.projGridEma.fill(0);
        this.pilotDcInitialized = false;
        this.zoneExtInit.fill(0);
        this.ringAmpInit.fill(0);
        this.ringBiasScale.fill(1);
        this.ringOnesEma.fill(0.5);
        this.ringOnesSlots.fill(0);
        this.ringActiveCounts.fill(0);
        this.prevZoneDiffs.fill(0);
        this.softSlotHead = 0;
        this.softSlotCount = 0;
        this.hasPriorLock = false;
        this.pllTracker.resetCrossing();
      }
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: false,
        slotFired: false,
        pilotAmp: 0,
        onesRatio: this.lastOnesRatio,
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    if (!ellipse.tiltWarning) this.tiltWarnStreak = 0;

    const keepWindowMs = this.slotDurationMs * 4.25;
    while (this.frameCount > 0 && timeMs - this.framePool[this.frameHead].timeMs > keepWindowMs) {
      this.frameHead = (this.frameHead + 1) % MAX_FRAME_BUFFER;
      this.frameCount--;
    }

    const slotMs = this.slotDurationMs;
    // Guard against the 16.7 ms raised-cosine ramp at slot boundaries while preserving >=72% active window
    const edgeGuard = this.frameDtEmaMs <= 22 ? Math.min(14, slotMs * 0.14) : Math.min(8, slotMs * 0.08);
    const rsSkewMs = this.rsComp.getSkewMs();

    // Precompute per-bin vertical ROI offset yFrac ∈ [-0.5, +0.5] with projective foreshortening
    const cosPhi = Math.cos(ellipse.phi);
    const sinPhi = Math.sin(ellipse.phi);
    const rawAppliedK = appliedKOverride !== undefined ? appliedKOverride : (Number.isFinite(ellipse.projK) ? ellipse.projK! : 0);
    const appliedK = Math.max(-0.5, Math.min(0.5, rawAppliedK));
    const hasAppliedProj = Math.abs(appliedK) > 1e-4;
    const s1k2App = hasAppliedProj ? Math.sqrt(Math.max(1e-6, 1 - appliedK * appliedK)) : 1.0;
    const invRoi = 1 / ROI_SIZE;
    for (let r = 0; r < 3; r++) {
      const rMid = 0.5 * (RING_SPECS[r].rMin + RING_SPECS[r].rMax);
      const yOut = this.binYFrac[r];
      for (let bin = 0; bin < PILOT_BINS; bin++) {
        const u = rMid * BIN_COS[bin];
        const v = rMid * BIN_SIN[bin];
        const uD = cosPhi * u + sinPhi * v;
        const vD = -sinPhi * u + cosPhi * v;
        let xe = uD;
        let ye = vD;
        if (hasAppliedProj) {
          const invDen = 1 / Math.max(0.2, 1 - appliedK * vD);
          xe = s1k2App * uD * invDen;
          ye = (vD - appliedK) * invDen;
        }
        const yPx = ellipse.cy + sinPhi * ellipse.a * xe + cosPhi * ellipse.b * ye;
        yOut[bin] = Math.max(-0.5, Math.min(0.5, yPx * invRoi - 0.5));
      }
      this.q0All[r].fill(0);
      this.q1All[r].fill(0);
      this.q0AllW[r].fill(0);
      this.q1AllW[r].fill(0);
      this.pilotReAll[r].fill(0);
      this.pilotImAll[r].fill(0);
      this.pilotDcAll[r].fill(0);
      this.pilotWAll[r].fill(0);
    }

    // 1. Pass A: 2-slot DBPSK accumulation + 4-slot DC mean for coherent 5 Hz pilot DFT
    const dftWindowMs = slotMs * 4.0;
    const omegaPilot = Math.PI / slotMs;
    let currFrameCount = 0;
    let prevFrameCount = 0;
    let dftFrameCount = 0;

    for (let k = 0; k < this.frameCount; k++) {
      const f = this.framePool[(this.frameHead + k) % MAX_FRAME_BUFFER];
      const baseAge = timeMs - f.timeMs;
      if (baseAge < -rsSkewMs || baseAge > dftWindowMs + rsSkewMs) continue;

      if (baseAge >= 0 && baseAge <= dftWindowMs) dftFrameCount++;
      if (baseAge >= edgeGuard && baseAge <= slotMs - edgeGuard) currFrameCount++;
      else if (baseAge >= slotMs + edgeGuard && baseAge <= 2 * slotMs - edgeGuard) prevFrameCount++;

      for (let r = 0; r < 3; r++) {
        const src = f.ringSignals[r];
        const srcW = f.ringWeights[r];
        const yFrac = this.binYFrac[r];
        const cSum = this.q0All[r], cW = this.q0AllW[r];
        const pSum = this.q1All[r], pW = this.q1AllW[r];
        const dcSum = this.pilotDcAll[r], dcW = this.pilotWAll[r];

        for (let i = 0; i < PILOT_BINS; i++) {
          const w = srcW[i];
          if (w <= 0) continue;
          const age = baseAge - yFrac[i] * rsSkewMs;
          if (age < 0 || age > dftWindowMs) continue;

          const sigW = src[i] * w;
          dcSum[i] += sigW;
          dcW[i] += w;

          if (age >= edgeGuard && age <= slotMs - edgeGuard) {
            cSum[i] += sigW;
            cW[i] += w;
          } else if (age >= slotMs + edgeGuard && age <= 2 * slotMs - edgeGuard) {
            pSum[i] += sigW;
            pW[i] += w;
          }
        }
      }
    }

    if (currFrameCount === 0 || prevFrameCount === 0 || dftFrameCount < 6) {
      this.pllTracker.resetCrossing();
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: this.pilotLocked,
        slotFired: false,
        softSlotCount: this.softSlotCount,
        tiltWarnStreak: this.tiltWarnStreak,
        invalidEllipseCount: this.invalidEllipseCount,
        projKConfidence: this.geomTracker.getProjKConfidence(),
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    // Finalize per-bin 4-slot DC mean & precompute per-bin rolling-shutter skew phasor
    // (factors Pass B's ~8,640 inner trig calls down to 360 + 2*frames via angle addition)
    const omegaSkew = omegaPilot * rsSkewMs;
    for (let r = 0; r < 3; r++) {
      const dcSum = this.pilotDcAll[r], dcW = this.pilotWAll[r];
      const yFrac = this.binYFrac[r];
      const cosSkew = this.binCosSkew[r];
      const sinSkew = this.binSinSkew[r];
      for (let i = 0; i < PILOT_BINS; i++) {
        dcSum[i] = dcW[i] > 0 ? dcSum[i] / dcW[i] : 0;
        const skewAng = omegaSkew * yFrac[i];
        cosSkew[i] = Math.cos(skewAng);
        sinSkew[i] = Math.sin(skewAng);
      }
    }

    // 2. Pass B: Coherent complex DFT at pilot carrier omega = pi / slotMs over 4*slotMs
    //    (100% DC-free, constant-envelope, +12 dB rejection of Ring-2 DBPSK data transitions)
    for (let k = 0; k < this.frameCount; k++) {
      const f = this.framePool[(this.frameHead + k) % MAX_FRAME_BUFFER];
      const baseAge = timeMs - f.timeMs;
      if (baseAge < -rsSkewMs || baseAge > dftWindowMs + rsSkewMs) continue;
      const baseAng = -omegaPilot * baseAge;
      const cosBase = Math.cos(baseAng);
      const sinBase = Math.sin(baseAng);

      for (let r = 0; r < 3; r++) {
        const src = f.ringSignals[r];
        const srcW = f.ringWeights[r];
        const yFrac = this.binYFrac[r];
        const cosSkew = this.binCosSkew[r];
        const sinSkew = this.binSinSkew[r];
        const dcMean = this.pilotDcAll[r];
        const reOut = this.pilotReAll[r];
        const imOut = this.pilotImAll[r];

        for (let i = 0; i < PILOT_BINS; i++) {
          const w = srcW[i];
          if (w <= 0) continue;
          const age = baseAge - yFrac[i] * rsSkewMs;
          if (age < 0 || age > dftWindowMs) continue;
          const cS = cosSkew[i];
          const sS = sinSkew[i];
          // ang = baseAng + skewAng = -omegaPilot * (baseAge - yFrac[i] * rsSkewMs)
          const cosAng = cosBase * cS - sinBase * sS;
          const sinAng = sinBase * cS + cosBase * sS;
          const centered = (src[i] - dcMean[i]) * w;
          reOut[i] += centered * cosAng;
          imOut[i] -= centered * sinAng;
        }
      }
    }

    // Normalize complex pilot phasors & compute per-bin 2-slot DBPSK means
    const minDftW = Math.max(1.5, dftFrameCount * 0.25);
    for (let r = 0; r < 3; r++) {
      const cSum = this.q0All[r], cW = this.q0AllW[r];
      const pSum = this.q1All[r], pW = this.q1AllW[r];
      const reOut = this.pilotReAll[r], imOut = this.pilotImAll[r];
      const dcW = this.pilotWAll[r];
      const vOut = this.pilotValidAll[r];
      const cMeanOut = this.currRingMean[r];
      const pMeanOut = this.prevRingMean[r];
      const dW = this.dataRingWeights[r];
      for (let i = 0; i < PILOT_BINS; i++) {
        const wDft = dcW[i];
        if (wDft >= minDftW) {
          const invW = 2 / wDft;
          reOut[i] *= invW;
          imOut[i] *= invW;
          vOut[i] = 1.0;
        } else {
          reOut[i] = 0;
          imOut[i] = 0;
          vOut[i] = 0;
        }
        const wc = cW[i];
        const wp = pW[i];
        if (wc > 0 && wp > 0) {
          cMeanOut[i] = cSum[i] / wc;
          pMeanOut[i] = pSum[i] / wp;
          dW[i] = Math.min(1, Math.min(wc / currFrameCount, wp / prevFrameCount));
        } else {
          cMeanOut[i] = 0;
          pMeanOut[i] = 0;
          dW[i] = 0;
        }
      }
    }
    for (let i = 0; i < PILOT_BINS; i++) {
      this.pilotDiff[i] = Math.hypot(
        this.pilotReAll[PILOT_RING_INDEX][i],
        this.pilotImAll[PILOT_RING_INDEX][i]
      );
    }

    // Stage B: Hybrid Projective Boost Search (resolves 2-fold tilt-sign duality + vanishing line)
    let bestDeltaK = 0;
    let sumSq = 0;

    const maxPhysK = Math.min(
      0.28,
      0.42 * Math.sqrt(Math.max(0, 1 - ellipse.aspectRatio * ellipse.aspectRatio))
    );

    // Engage Stage-B projective boost when perspective tilt can produce >=0.06 boost
    if (maxPhysK >= 0.06) {
      if (this.geomTracker.getProjKConfidence() < 0.5) {
        // Acquisition sweep over physically plausible total projective boosts with EMA smoothing
        const zeroIdx = 6; // deltaK = 0
        let bestGridIdx = zeroIdx;
        let bestGridScore = -1;
        let bestSnrForLock = 0;
        for (let g = 0; g < PROJ_GRID_DELTAS.length; g++) {
          const dk = PROJ_GRID_DELTAS[g];
          if (Math.abs(composeProjectiveBoost(appliedK, dk)) > maxPhysK) continue;
          this.evalPilotForDeltaK(dk, cosPhi, sinPhi, this.candDots, this.candDotsRe, this.candDotsIm);
          const evAbsDot = this.pilotEvalOut[1];
          const evSnr = this.pilotEvalOut[2];
          const qScore = evAbsDot * evSnr;
          this.projGridEma[g] = 0.72 * this.projGridEma[g] + 0.28 * qScore;
          if (this.projGridEma[g] > bestGridScore) {
            bestGridScore = this.projGridEma[g];
            bestGridIdx = g;
            bestSnrForLock = evSnr;
          }
        }
        // Require a clear margin over dk=0 (+18% near-frontal AR>=0.90, +12% tilted) before adopting non-zero boost
        const dkZeroMargin = ellipse.aspectRatio >= 0.90 ? 1.18 : 1.12;
        if (bestGridIdx !== zeroIdx && bestGridScore < this.projGridEma[zeroIdx] * dkZeroMargin) {
          bestGridIdx = zeroIdx;
        }
        bestDeltaK = PROJ_GRID_DELTAS[bestGridIdx];
        this.evalPilotForDeltaK(bestDeltaK, cosPhi, sinPhi, this.rawDots, this.rawDotsRe, this.rawDotsIm);
        const finalAbsDot = this.pilotEvalOut[1];
        sumSq = this.pilotEvalOut[3];
        if (!ellipse.tiltWarning && this.lastValidPilots >= 2 && bestSnrForLock > 2.25 && finalAbsDot > 0.012) {
          const prevConf = this.geomTracker.getProjKConfidence();
          const lockedK = this.geomTracker.updateProjK(appliedK, bestDeltaK, bestSnrForLock);
          ellipse.projK = lockedK;
          if (prevConf < 0.5 && this.geomTracker.getProjKConfidence() >= 0.5 && Math.abs(lockedK) > 0.06) {
            // Damp pre-rectification rotation EMA only upon confirmed Stage-B lock transition
            for (let s = 0; s < PILOT_BINS; s++) this.rotationPowerEma[s] *= 0.35;
            if (this.pilotLocked) this.rotJumpStreak = 3;
          }
        }
      } else {
        // Locked fine tracking over {-0.03, 0, +0.03}
        let bestScore = -1;
        let bestSnr = 0;
        for (let g = 0; g < PROJ_REFINE_DELTAS.length; g++) {
          const dk = PROJ_REFINE_DELTAS[g];
          if (dk !== 0 && Math.abs(composeProjectiveBoost(appliedK, dk)) > maxPhysK) continue;
          this.evalPilotForDeltaK(dk, cosPhi, sinPhi, this.candDots, this.candDotsRe, this.candDotsIm);
          const evAbsDot = this.pilotEvalOut[1];
          const evSnr = this.pilotEvalOut[2];
          // Slight preference for dk=0 to avoid jitter
          const score = evAbsDot * evSnr * (dk === 0 ? 1.03 : 1.0);
          if (score > bestScore) {
            bestScore = score;
            bestDeltaK = dk;
            bestSnr = evSnr;
          }
        }
        this.evalPilotForDeltaK(bestDeltaK, cosPhi, sinPhi, this.rawDots, this.rawDotsRe, this.rawDotsIm);
        sumSq = this.pilotEvalOut[3];
        if (bestDeltaK !== 0 && this.lastValidPilots >= 2 && bestSnr > 2.35) {
          ellipse.projK = this.geomTracker.updateProjK(appliedK, bestDeltaK, bestSnr);
        }
      }
    } else {
      this.evalPilotForDeltaK(0, cosPhi, sinPhi, this.rawDots, this.rawDotsRe, this.rawDotsIm);
      sumSq = this.pilotEvalOut[3];
    }

    // Update true projected center (u=0, v=0) on telemetry
    projectiveTrueCenter(ellipse.cx, ellipse.cy, ellipse.b, ellipse.phi, ellipse.projK ?? 0, this.trueCtrOut);
    ellipse.trueCx = this.trueCtrOut[0];
    ellipse.trueCy = this.trueCtrOut[1];

    // Two-stage frame-rate-invariant rotation EMA: fast acquisition (110 ms) before lock, smooth tracking (240 ms) after lock
    const rotTauMs = this.pilotLocked ? 240 : 110;
    const rotAlpha = 1 - Math.exp(-frameDtMs / rotTauMs);
    const rotKeep = 1.0 - rotAlpha;
    for (let shift = 0; shift < PILOT_BINS; shift++) {
      const d = this.rawDots[shift];
      this.rotationPowerEma[shift] = rotKeep * this.rotationPowerEma[shift] + rotAlpha * (d * d);
    }

    let bestShift = 0;
    let bestEma = -1;
    for (let shift = 0; shift < PILOT_BINS; shift++) {
      if (this.rotationPowerEma[shift] > bestEma) {
        bestEma = this.rotationPowerEma[shift];
        bestShift = shift;
      }
    }

    const bestAbsScore = Math.abs(this.rawDots[bestShift]);
    const rms = Math.sqrt(sumSq / PILOT_BINS) + 1e-6;
    const snr = bestAbsScore / rms;

    // 3-point parabolic sub-bin interpolation (~0.5° angular precision)
    const yL = this.rotationPowerEma[(bestShift - 1 + PILOT_BINS) % PILOT_BINS];
    const yC = this.rotationPowerEma[bestShift];
    const yR = this.rotationPowerEma[(bestShift + 1) % PILOT_BINS];
    const denomP = yL - 2 * yC + yR;
    const subBin =
      Math.abs(denomP) > 1e-12 ? Math.max(-0.5, Math.min(0.5, (0.5 * (yL - yR)) / denomP)) : 0;
    const candidateTheta = (((bestShift + subBin + PILOT_BINS) % PILOT_BINS) / PILOT_BINS) * 2 * Math.PI;

    // Guard locked orientation against brief low-SNR noise jumps (>28°, e.g. 0° -> 94°/141° at SNR < 2.5)
    // while allowing smooth fine convergence within ±28° and rapid re-lock on genuine rotation.
    const JUMP_GUARD_RAD = (28 * Math.PI) / 180;
    const rawDiff = candidateTheta - this.lockedThetaRad;
    const dTheta = Math.abs((((rawDiff + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI);
    const lockedShift = Math.round((wrapAngle(this.lockedThetaRad) / (2 * Math.PI)) * PILOT_BINS) % PILOT_BINS;

    let activeTheta = candidateTheta;
    let jumpAccepted = false;
    if (this.pilotLocked && dTheta > JUMP_GUARD_RAD) {
      if (snr >= 2.05) {
        const tgtDiff = candidateTheta - this.rotJumpTargetRad;
        const dTgt = Math.abs((((tgtDiff + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI);
        if (this.rotJumpStreak > 0 && dTgt <= JUMP_GUARD_RAD) {
          this.rotJumpStreak++;
        } else {
          this.rotJumpStreak = 1;
          this.rotJumpTargetRad = candidateTheta;
        }
        if (this.rotJumpStreak >= 3) {
          jumpAccepted = true;
          this.lockedThetaRad = candidateTheta;
          this.rotJumpStreak = 0;
          this.rotDisagreeStreak = 0;
          // Zones have rotated onto new physical sectors; clear per-zone/ring envelope & soft-slot history
          this.zoneExtInit.fill(0);
          this.ringAmpInit.fill(0);
          this.ringBiasScale.fill(1);
          this.ringOnesEma.fill(0.5);
          this.ringOnesSlots.fill(0);
          this.ringActiveCounts.fill(0);
          this.prevZoneDiffs.fill(0);
          this.softSlotHead = 0;
          this.softSlotCount = 0;
        } else {
          activeTheta = this.lockedThetaRad;
        }
      } else {
        this.rotJumpStreak = Math.max(0, this.rotJumpStreak - 1);
        activeTheta = this.lockedThetaRad;
      }
    } else if (this.pilotLocked) {
      this.rotJumpStreak = 0;
    }

    this.poolBinsToZonesZeroGc(activeTheta, bestDeltaK, cosPhi, sinPhi);

    // Direct coherent complex pilot phasor from 4*slotMs DFT:
    const pllShift = activeTheta === candidateTheta ? bestShift : lockedShift;
    const pllRe = -this.rawDotsIm[pllShift];
    const pllIm = this.rawDotsRe[pllShift];
    const pllMag = Math.hypot(pllRe, pllIm);

    // Decoupled 2-state phase-wrapped [φ, ω] PLL
    const minPllMag = 0.006;
    const slotFired = this.pllTracker.step(
      timeMs,
      pllRe,
      pllIm,
      pllMag,
      dftFrameCount,
      minPllMag,
      this.pllStepOut
    );

    let slotDecodeMs: number | undefined = undefined;
    if (slotFired) {
      // Update pilot DC/Amp EMAs strictly once per slot (10Hz, frame-rate invariant across 24/30/60fps)
      // so 60fps mid-slot triangle-wave troughs never pump pilotAmpEma or drag down zoneMaxEma.
      if (this.lastValidPilots > 0) {
        if (!this.pilotDcInitialized) {
          this.pilotDcEma = this.lastRawPilotDc;
          this.pilotAmpEma = Math.max(0.006, this.lastRawPilotAmp);
          this.pilotDcInitialized = true;
        } else {
          this.pilotDcEma = 0.65 * this.pilotDcEma + 0.35 * this.lastRawPilotDc;
          if (this.lastRawPilotAmp > 0.003) {
            this.pilotAmpEma = 0.72 * this.pilotAmpEma + 0.28 * this.lastRawPilotAmp;
          }
        }
      }

      if (!this.pilotLocked) {
        // Defer initial pilot lock while the orb is severely tilted or cropped (AR < 0.72),
        // e.g. partial slivers while raising the phone, so we don't lock onto a false angle.
        if (ellipse.tiltWarning) {
          this.lockAcquireStreak = 0;
        } else {
          // Require >= 2 consecutive angle-consistent (±15°) slots before initial pilotLocked = true
          // so half-filled 4-slot DFT windows never lock onto a transient 120° sidelobe (e.g. 240.5°).
          // Small/far orbs (a < 28px) or weak carrier (< 0.012) require 3 slots unless SNR >= 2.35.
          // Peak-to-second-peak check (excluding ±24° = ±8 bins around bestShift) to reject 1-pilot false locks
          let secondPeakEma = 0;
          for (let s = 0; s < PILOT_BINS; s++) {
            const dist = Math.min(
              (s - bestShift + PILOT_BINS) % PILOT_BINS,
              (bestShift - s + PILOT_BINS) % PILOT_BINS
            );
            if (dist > 8 && this.rotationPowerEma[s] > secondPeakEma) {
              secondPeakEma = this.rotationPowerEma[s];
            }
          }
          const peakRatio = secondPeakEma > 1e-12 ? bestEma / secondPeakEma : 10;
          const minPeakRatio = snr >= 2.35 ? 1.35 : 1.60;
          const isWellFramed = ellipse.a >= 28 && this.pilotAmpEma >= 0.012;
          const qualAcq = snr >= 1.65 && this.pilotAmpEma >= 0.007 && peakRatio >= minPeakRatio;
          const requiredStreak = isWellFramed && snr >= 1.95 ? 2 : snr >= 2.35 ? 2 : 3;
          if (qualAcq) {
            const ACQ_CONSISTENCY_RAD = (15 * Math.PI) / 180;
            const acqDiff = candidateTheta - this.lockAcquireThetaRad;
            const dAcq = Math.abs(
              ((((acqDiff + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI
            );
            if (this.lockAcquireStreak > 0 && dAcq <= ACQ_CONSISTENCY_RAD) {
              this.lockAcquireStreak++;
            } else {
              this.lockAcquireStreak = 1;
              this.lockAcquireThetaRad = candidateTheta;
            }
            if (this.lockAcquireStreak >= requiredStreak) {
              const relockDiff = candidateTheta - this.lockedThetaRad;
              const dRelock = Math.abs(
                ((((relockDiff + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI
              );
              const sameOrientation = this.hasPriorLock && dRelock <= ACQ_CONSISTENCY_RAD;
              this.lockedThetaRad = candidateTheta;
              this.pilotLocked = true;
              this.hasPriorLock = true;
              this.lockAcquireStreak = 0;
              this.rotJumpStreak = 0;
              this.lowSnrStreak = 0;
              this.rotDisagreeStreak = 0;
              // Flush soft-slot history unless re-locking at the exact same orientation after a 1-frame blip
              if (!sameOrientation) {
                this.softSlotHead = 0;
                this.softSlotCount = 0;
              }
            }
          } else {
            this.lockAcquireStreak = 0;
          }
        }
      } else {
        this.geomTracker.noteSlotSnr(snr);
        if (snr < 1.35 || this.pilotAmpEma < 0.006) {
          this.lowSnrStreak++;
          if (this.lowSnrStreak >= 4) {
            // Self-healing unlock on sustained dead/lost carrier so fast 110ms acquisition re-engages
            this.pilotLocked = false;
            this.lowSnrStreak = 0;
            this.rotJumpStreak = 0;
            this.rotDisagreeStreak = 0;
            this.zoneExtInit.fill(0);
            this.ringAmpInit.fill(0);
            this.ringBiasScale.fill(1);
            this.ringOnesEma.fill(0.5);
            this.ringOnesSlots.fill(0);
            this.ringActiveCounts.fill(0);
            this.prevZoneDiffs.fill(0);
            this.softSlotHead = 0;
            this.softSlotCount = 0;
            this.hasPriorLock = false;
            for (let s = 0; s < PILOT_BINS; s++) this.rotationPowerEma[s] *= 0.25;
          }
        } else {
          this.lowSnrStreak = 0;
        }

        if (this.pilotLocked) {
          if (dTheta <= JUMP_GUARD_RAD || jumpAccepted) {
            this.rotDisagreeStreak = 0;
            if (snr >= 1.65) {
              this.lockedThetaRad = activeTheta;
            }
          } else if (snr >= 1.65) {
            this.rotDisagreeStreak++;
            if (this.rotDisagreeStreak >= 6) {
              // Escape persistent false-angle lock when candidate consistently disagrees for ~0.6s
              this.lockedThetaRad = candidateTheta;
              this.rotDisagreeStreak = 0;
              this.rotJumpStreak = 0;
              this.zoneExtInit.fill(0);
              this.ringAmpInit.fill(0);
              this.ringBiasScale.fill(1);
              this.ringOnesEma.fill(0.5);
              this.ringOnesSlots.fill(0);
              this.ringActiveCounts.fill(0);
              this.prevZoneDiffs.fill(0);
              this.softSlotHead = 0;
              this.softSlotCount = 0;
            }
          }
        }
      }

      // Update per-ring amplitude reference & Robbins-Monro sign-balance multiplier strictly once per slot (10Hz)
      const slotPilotAmp = Math.max(0.004, this.pilotAmpEma);
      for (let r = 0; r < 3; r++) {
        const rs = this.ringStatsOut[r];
        const minActive = r === 0 ? 1 : 2;
        if (rs.meanDiffMag > 0.002 && this.ringActiveCounts[r] >= minActive) {
          const clampedR = Math.max(0.35 * slotPilotAmp, Math.min(3.00 * slotPilotAmp, rs.meanDiffMag));
          if (!this.ringAmpInit[r]) {
            this.ringAmpEma[r] = clampedR;
            this.ringAmpInit[r] = 1;
          } else {
            this.ringAmpEma[r] = 0.78 * this.ringAmpEma[r] + 0.22 * clampedR;
          }
          // Multi-slot smoothed deadband Robbins-Monro bias correction (locked-only, >=12 slots warmup):
          // ignores unlocked transients and single-block bit-pattern variance while smoothly
          // eliminating persistent ring-level 0/1 skew (e.g. attenuated Ring-2 0.431 -> ~0.48-0.50).
          if (this.pilotLocked && this.lastValidPilots >= 3) {
            if (this.ringOnesSlots[r] < 65535) this.ringOnesSlots[r]++;
            this.ringOnesEma[r] = 0.92 * this.ringOnesEma[r] + 0.08 * rs.onesRatio;
            if (this.ringOnesSlots[r] >= 12) {
              const emaSkew = this.ringOnesEma[r] - 0.5;
              if (Math.abs(emaSkew) > 0.05) {
                const adj = (emaSkew - Math.sign(emaSkew) * 0.05) * 0.25;
                this.ringBiasScale[r] = Math.max(0.75, Math.min(1.25, this.ringBiasScale[r] + adj));
              } else {
                this.ringBiasScale[r] = 0.98 * this.ringBiasScale[r] + 0.02;
              }
            }
          }
          rs.biasScale = this.ringBiasScale[r];
        }
      }

      // Update per-zone spatial envelope (zoneMaxEma) strictly once per slot (10Hz)
      for (let i = 0; i < DATA_ZONES; i++) {
        if (this.dataValidRatio[i] >= 0.12) {
          const dz = DATA_ZONE_LIST[i];
          const z = dz.id;
          const r = dz.ring;
          const refAmp = this.ringAmpInit[r] ? Math.max(0.004, this.ringAmpEma[r]) : slotPilotAmp;
          const diffMag = this.dataDiffMag[i];
          const clampedObs = Math.max(0.60 * refAmp, Math.min(3.50 * refAmp, diffMag));
          if (!this.zoneExtInit[z]) {
            this.zoneMaxEma[z] = 1.65 * refAmp;
            this.zoneExtInit[z] = 1;
          } else if (diffMag > this.zoneMaxEma[z]) {
            this.zoneMaxEma[z] = 0.86 * this.zoneMaxEma[z] + 0.14 * clampedObs;
          } else {
            const target = Math.max(clampedObs, 0.68 * refAmp);
            this.zoneMaxEma[z] = 0.86 * this.zoneMaxEma[z] + 0.14 * target;
          }
        }
      }

      const alpha = this.pllStepOut[1];
      const slotRingIdx = this.pilotLocked
        ? (this.softSlotHead + this.softSlotCount) % MAX_SOFT_SLOT_RING
        : 0;
      const soft32 = this.softSlotPool[slotRingIdx];
      for (let i = 0; i < DATA_ZONES; i++) {
        const dz = DATA_ZONE_LIST[i];
        soft32[dz.dataBitIndex] =
          (1 - alpha) * this.prevZoneDiffs[dz.id] + alpha * this.zoneDiffs[dz.id];
      }
      if (this.pilotLocked) {
        const meanValidAll =
          (this.ringStatsOut[0].meanValidRatio +
            this.ringStatsOut[1].meanValidRatio +
            this.ringStatsOut[2].meanValidRatio) /
          3;
        this.softSlotWeights[slotRingIdx] = Math.max(
          0.25,
          Math.min(2.0, Math.max(0, snr) * Math.max(0.25, meanValidAll))
        );
        if (this.softSlotCount === MAX_SOFT_SLOT_RING) {
          this.softSlotHead = (this.softSlotHead + 1) % MAX_SOFT_SLOT_RING;
        } else {
          this.softSlotCount++;
        }
      }

      const tSlotDec0 = performance.now();
      const st = await this.assembler.pushSoftSlot(soft32, this.pilotLocked);

      if (!st.complete && this.pilotLocked && this.softSlotCount >= 16) {
        const n = this.softSlotCount;
        const activeProf = this.assembler.getActiveProfile();
        let tryProfiles: readonly typeof RS_PROFILE_SHORT[];
        if (activeProf) {
          this.singleProfileScratch[0] = activeProf;
          tryProfiles = this.singleProfileScratch;
        } else {
          tryProfiles = this.bothProfiles;
        }
        let combinedOk = false;

        for (let pi = 0; pi < tryProfiles.length && !combinedOk; pi++) {
          const prof = tryProfiles[pi];
          const S = prof.slots;
          const avgBuf = prof.n === RS_PROFILE_STANDARD.n ? this.avgSoft384 : this.avgSoft256;
          const unlockedPeriods =
            prof.n === RS_PROFILE_STANDARD.n
              ? UNLOCKED_CAROUSEL_PERIODS_STD
              : UNLOCKED_CAROUSEL_PERIODS_SHORT;
          const parityBlocks = st.totalBlocks >= 3 ? Math.floor(st.totalBlocks / 3) : 0;
          const periodCount = st.totalBlocks > 0 ? 1 : unlockedPeriods.length;

          for (let p = 0; p < periodCount && !combinedOk; p++) {
            const basePeriod =
              st.totalBlocks > 0
                ? (st.totalBlocks + parityBlocks) * S
                : unlockedPeriods[p];
            if (basePeriod < S || n < basePeriod + S - 1) continue;

            // Seed avgBuf with pass 0 (current window) weighted by per-slot SNR × validity
            // and compute current-window L2 norm once for normalized cosine-similarity gating.
            avgBuf.fill(0);
            let curNorm2 = 0;
            for (let s = 0; s < S; s++) {
              const curIdx = (this.softSlotHead + n - S + s) % MAX_SOFT_SLOT_RING;
              const curVec = this.softSlotPool[curIdx];
              const curW = this.softSlotWeights[curIdx];
              const base = s * DATA_ZONES;
              for (let b = 0; b < DATA_ZONES; b++) {
                const v = curVec[b];
                curNorm2 += v * v;
                avgBuf[base + b] = v * curW;
              }
            }
            if (curNorm2 <= 1e-9) continue;

            // Chained per-pass local lag jitter ({0, -1, +1}) with normalized cosine-similarity gating
            // (cosSim >= 0.18) and quality weighting: tracks both one-off slips and cumulative ±1/pass drift
            // in a single RS decode call per period (3x fewer softSlotPool decodes) without poisoning clean passes.
            let combinedPasses = 1;
            let lagAnchor = n - S;
            for (let passIdx = 1; passIdx < 5; passIdx++) {
              const nominalLag = lagAnchor - basePeriod;
              if (nominalLag + 1 < 0) break;

              let bestLag = -1;
              let bestCos = 0.18;
              for (let di = 0; di < LAG_JITTER_DELTAS.length; di++) {
                const delta = LAG_JITTER_DELTAS[di];
                const candLag = nominalLag + delta;
                if (candLag < 0 || candLag + S > lagAnchor) continue;
                let dot = 0;
                let lagNorm2 = 0;
                for (let s = 0; s < S; s++) {
                  const curVec = this.softSlotPool[(this.softSlotHead + n - S + s) % MAX_SOFT_SLOT_RING];
                  const lagVec = this.softSlotPool[(this.softSlotHead + candLag + s) % MAX_SOFT_SLOT_RING];
                  for (let b = 0; b < DATA_ZONES; b++) {
                    const lv = lagVec[b];
                    dot += curVec[b] * lv;
                    lagNorm2 += lv * lv;
                  }
                }
                if (dot <= 0 || lagNorm2 <= 1e-9) continue;
                const cosSim = dot / Math.sqrt(curNorm2 * lagNorm2);
                if (bestLag < 0 ? cosSim >= bestCos : cosSim > bestCos) {
                  bestCos = cosSim;
                  bestLag = candLag;
                }
              }

              if (bestLag < 0) {
                lagAnchor = nominalLag;
                continue;
              }
              lagAnchor = bestLag;
              const qualScale = Math.min(1.0, bestCos / 0.50);
              for (let s = 0; s < S; s++) {
                const lagIdx = (this.softSlotHead + bestLag + s) % MAX_SOFT_SLOT_RING;
                const lagVec = this.softSlotPool[lagIdx];
                const lagW = this.softSlotWeights[lagIdx] * qualScale;
                const base = s * DATA_ZONES;
                for (let b = 0; b < DATA_ZONES; b++) avgBuf[base + b] += lagVec[b] * lagW;
              }
              combinedPasses++;
            }

            if (combinedPasses < 2) continue;
            const ok = await this.assembler.tryDecodeSoftWindow(avgBuf, prof, this.pilotLocked);
            if (ok) {
              combinedOk = true;
              break;
            }
          }
        }
      }
      slotDecodeMs = performance.now() - tSlotDec0;
    }

    this.prevZoneDiffs.set(this.zoneDiffs);

    return {
      ellipse,
      rotationDeg: (wrapAngle(this.pilotLocked ? this.lockedThetaRad : candidateTheta) * 180) / Math.PI,
      pilotSnr: Math.max(0, snr),
      pilotLocked: this.pilotLocked,
      slotFired,
      pilotAmp: this.pilotAmpEma,
      onesRatio: this.lastOnesRatio,
      ringStats: this.ringStatsOut,
      slotDecodeMs,
      softSlotCount: this.softSlotCount,
      tiltWarnStreak: this.tiltWarnStreak,
      invalidEllipseCount: this.invalidEllipseCount,
      projKConfidence: this.geomTracker.getProjKConfidence(),
      rsSkewMs,
      assembler: this.assembler.getStatus(),
      zoneDiffs: this.zoneDiffs,
      pilotRingDiff: this.pilotDiff,
    };
  }
}
