import {
  DEFAULT_SLOT_DURATION_MS,
} from '../core/modem.ts';
import { AssemblerStatus, CarouselAssembler } from '../core/protocol.ts';
import {
  DATA_ZONE_LIST,
  PILOT_ANGLES_DEG,
  PILOT_RING_INDEX,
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
export const PILOT_BINS = 72; // 5° angular resolution

const MAX_SAMPLES_PER_BIN = 64;
const MAX_FRAME_BUFFER = 48;
const MAX_SOFT_SLOT_RING = 96;
const RIM_RAYS = 36; // 10° angular rays for glare-immune outer-rim refinement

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
  /** Signed projective boost k along minor axis (0 = affine). */
  projK?: number;
  /** Projectively corrected canonical orb origin (u=0, v=0) in ROI pixels. */
  trueCx?: number;
  trueCy?: number;
}

export interface FrameTelemetry {
  ellipse: OrbEllipse;
  rotationDeg: number;
  pilotSnr: number;
  pilotLocked: boolean;
  slotFired: boolean;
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

const UNLOCKED_CAROUSEL_PERIODS = [8, 16, 24] as const;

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
    outPair[0] = med;
    outPair[1] = 0;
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
  isDarkBg: boolean
): number {
  const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
  const chroma = maxC - minC;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;

  // Reject hard-clipped white glare
  if ((lum > 240 && chroma < 26) || minC > 238) return 0;

  if (!isDarkBg) {
    // Reject soft non-clipped desaturated glare on Light Mode
    if (lum > Math.max(210, bgLum * 0.90) && chroma < 22) return 0;
    const dR = bgR - r;
    const dG = bgG - g;
    const dB = bgB - b;
    // Blue cloud absorbs R (and moderately G) relative to warm/neutral background, regardless of AWB
    const rawW = Math.max(dR - dB, 0.75 * dR + 0.25 * dG - dB) - 9;
    if (rawW <= 5) return 0;
    return rawW < 20 ? rawW : 20;
  } else {
    if (lum < 10) return 0;
    const dR = r - bgR;
    const dG = g - bgG;
    const dB = b - bgB;
    const rawW = Math.max(dB - 0.55 * dR, 0.65 * dB + 0.35 * dG - 0.55 * dR) - 9;
    if (rawW <= 5) return 0;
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
    tiltWarning: aspectRatio < 0.78,
    inkStrength: sumW / ((size * size) / 4),
    bgLum,
  };
}

/**
 * Orthogonal Pilot/Data Real-Time CV & Manchester Differential Decoder (v5.0 Phase 2).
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
  private readonly q2All: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly q3All: [Float32Array, Float32Array, Float32Array] = [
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
  private readonly q2AllW: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly q3AllW: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly pilotDiffAll: [Float32Array, Float32Array, Float32Array] = [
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
  private readonly candDots = new Float32Array(PILOT_BINS);
  private readonly warpedPilotDiff = new Float32Array(PILOT_BINS);
  private readonly warpedPilotW = new Float32Array(PILOT_BINS);

  private readonly firstSum: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly firstW: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly secondSum: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly secondW: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];

  private readonly pilotDiff = new Float32Array(PILOT_BINS);
  private readonly rawDots = new Float32Array(PILOT_BINS);
  private readonly dataRingDiffs: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];
  private readonly dataRingWeights: [Float32Array, Float32Array, Float32Array] = [
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
    new Float32Array(PILOT_BINS),
  ];

  private readonly zoneDiffs = new Float32Array(TOTAL_ZONES);
  private readonly zoneWeightSums = new Float32Array(TOTAL_ZONES);
  private readonly zoneTotalBins = new Float32Array(TOTAL_ZONES);
  private readonly prevZoneDiffs = new Float32Array(TOTAL_ZONES);
  private readonly emptyDiff = new Float32Array(TOTAL_ZONES);
  private readonly emptyPilot = new Float32Array(PILOT_BINS);

  // Preallocated PLL ring & soft-slot ring
  private readonly pllTimeBuf = new Float64Array(MAX_FRAME_BUFFER);
  private readonly pllDotBuf = new Float32Array(MAX_FRAME_BUFFER);
  private pllHead = 0;
  private pllCount = 0;

  private readonly softSlotPool: Float32Array[] = [];
  private softSlotCount = 0;
  private softSlotHead = 0;
  private readonly avgSoft192 = new Float32Array(192);

  private lockedThetaRad = 0;
  private pilotLocked = false;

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
      this.softSlotPool.push(new Float32Array(24));
    }
  }

  reset(): void {
    this.frameHead = 0;
    this.frameCount = 0;
    this.assembler.reset();
    this.rotationPowerEma.fill(0);
    this.pllHead = 0;
    this.pllCount = 0;
    this.prevZoneDiffs.fill(0);
    this.softSlotCount = 0;
    this.softSlotHead = 0;
    this.lockedThetaRad = 0;
    this.pilotLocked = false;
    this.lastProcessedTimeMs = -Infinity;
    this.geomTracker.reset();
    this.pllTracker.reset();
    this.rsComp.reset();
    this.projGridEma.fill(0);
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

        const lum = 0.2126 * rC + 0.7152 * gC + 0.0722 * bC;
        const maxC = rC > gC ? (rC > bC ? rC : bC) : (gC > bC ? gC : bC);
        const minC = rC < gC ? (rC < bC ? rC : bC) : (gC < bC ? gC : bC);
        const chroma = maxC - minC;

        // Reject only truly saturated/clipped glare and crushed shadows:
        // non-clipped additive white glare (+g, +g, +g) cancels identically in (R - G)!
        if ((lum > 242 && chroma < 12) || minC > 240) continue;
        if (isDarkBg && lum < 9) continue;

        // Pure Bayer R+2G opponent-chroma axis (99.8-100% carrier energy, immune to Night Shift B-loss)
        const denom = Math.max(48, rC + gC + bC);
        const chromaSig = (rC - gC) / denom;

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

        if (validN === 0 || validRatio < 0.30) {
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
          // Reliability weight: scales with valid pixel fraction and inverse robust variance
          wOut[bin] = validRatio / (1 + sigma * sigma * 400);
        }
      }
    }
  }

  /**
   * Unpack a GPU 72×12 RGBA8 polar-unwarp FBO buffer into the preallocated ring frame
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
        if (validN === 0 || validRatio < 0.30) {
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
          wOut[bin] = validRatio / (1 + sigma * sigma * 400);
        }
      }
    }
  }

  private poolBinsToZonesZeroGc(
    theta0Rad: number,
    deltaK = 0,
    cosPhi = 1,
    sinPhi = 0
  ): void {
    this.zoneDiffs.fill(0);
    this.zoneWeightSums.fill(0);
    this.zoneTotalBins.fill(0);

    const hasResidualProj = Math.abs(deltaK) >= 0.04;
    const s1k2 = hasResidualProj ? Math.sqrt(Math.max(1e-6, 1 - deltaK * deltaK)) : 1.0;
    const binScale = PILOT_BINS / (2 * Math.PI);

    for (let rIdx = 0; rIdx < 3; rIdx++) {
      const spec = RING_SPECS[rIdx];
      const rMid = 0.5 * (spec.rMin + spec.rMax);
      for (let bin = 0; bin < PILOT_BINS; bin++) {
        const theta = ((bin + 0.5) / PILOT_BINS) * 2 * Math.PI;
        const u = rMid * Math.cos(theta);
        const v = rMid * Math.sin(theta);
        const zIdx = sampleZoneIndex(u, v, theta0Rad, 0.14);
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
          if (rW < 0.38) srcRing = 0;
          else if (rW >= 0.38 && rW < 0.68) srcRing = 1;
          else if (rW >= 0.68 && rW <= 0.96) srcRing = 2;
          else continue;
          let angW = Math.atan2(vW, uW);
          if (angW < 0) angW += 2 * Math.PI;
          srcBin = Math.floor(angW * binScale) % PILOT_BINS;
        }

        const w = this.dataRingWeights[srcRing][srcBin];
        if (w > 0) {
          this.zoneDiffs[zIdx] += this.dataRingDiffs[srcRing][srcBin] * w;
          this.zoneWeightSums[zIdx] += w;
        }
      }
    }

    for (let z = 0; z < TOTAL_ZONES; z++) {
      const total = this.zoneTotalBins[z];
      const wSum = this.zoneWeightSums[z];
      // Emit LLR = 0 (erasure) if >60% of a zone is clipped/glared
      if (total > 0 && wSum / total >= 0.35) {
        this.zoneDiffs[z] /= wSum;
      } else {
        this.zoneDiffs[z] = 0;
      }
    }
  }

  async processFrame(
    rgba: Uint8ClampedArray,
    timeMs: number,
    size = ROI_SIZE
  ): Promise<FrameTelemetry> {
    const rawEllipse = fitOrbEllipse(rgba, size);
    if (!rawEllipse.valid) {
      const ellipse = rawEllipse;
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: false,
        slotFired: false,
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    if (timeMs <= this.lastProcessedTimeMs) {
      return {
        ellipse: rawEllipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: this.pilotLocked,
        slotFired: false,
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
   * Fast GPU path: decodes directly from a 72×12 RGBA8 polar-unwarp FBO buffer (3,456 B).
   */
  async processPolarFrame(
    polarRgba: Uint8ClampedArray,
    timeMs: number,
    ellipse: OrbEllipse
  ): Promise<FrameTelemetry> {
    if (!ellipse.valid) {
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: false,
        slotFired: false,
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    if (timeMs <= this.lastProcessedTimeMs) {
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: this.pilotLocked,
        slotFired: false,
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    const appliedK = Number.isFinite(ellipse.projK) ? ellipse.projK! : 0;
    const trackedEllipse = this.geomTracker.predict(ellipse, timeMs);
    trackedEllipse.projK = appliedK;
    const frame = this.allocFrameSlot(timeMs);
    this.unpackPolarFrameRobust(polarRgba, frame);
    return this.processBufferedFrame(trackedEllipse, timeMs);
  }

  /**
   * Zero-GC glare-masked circular pilot cross-correlation for a candidate residual projective boost Δk.
   * Writes 72 shift scores into `outDots` and [bestShift, bestAbsDot, snr, sumSq] into `this.pilotEvalOut`.
   */
  private evalPilotForDeltaK(
    deltaK: number,
    cosPhi: number,
    sinPhi: number,
    outDots: Float32Array
  ): void {
    let diffSrc: Float32Array;
    let validSrc: Float32Array;
    let validCount = 0;

    if (Math.abs(deltaK) < 1e-4) {
      diffSrc = this.pilotDiffAll[PILOT_RING_INDEX];
      validSrc = this.pilotValidAll[PILOT_RING_INDEX];
      for (let i = 0; i < PILOT_BINS; i++) {
        if (validSrc[i] > 0) validCount++;
      }
    } else {
      const s1k2 = Math.sqrt(Math.max(1e-6, 1 - deltaK * deltaK));
      const pilotSpec = RING_SPECS[PILOT_RING_INDEX];
      const rP = 0.5 * (pilotSpec.rMin + pilotSpec.rMax);
      const binScale = PILOT_BINS / (2 * Math.PI);
      diffSrc = this.warpedPilotDiff;
      validSrc = this.warpedPilotW;

      for (let bin = 0; bin < PILOT_BINS; bin++) {
        const theta = ((bin + 0.5) / PILOT_BINS) * 2 * Math.PI;
        const u = rP * Math.cos(theta);
        const v = rP * Math.sin(theta);
        // Forward residual boost in ellipse principal frame
        const uD = cosPhi * u + sinPhi * v;
        const vD = -sinPhi * u + cosPhi * v;
        const invDen = 1 / Math.max(0.2, 1 - deltaK * vD);
        const xe = s1k2 * uD * invDen;
        const ye = (vD - deltaK) * invDen;
        const uW = cosPhi * xe - sinPhi * ye;
        const vW = sinPhi * xe + cosPhi * ye;
        const rW = Math.hypot(uW, vW);

        let rIdx = -1;
        if (rW >= 0.06 && rW < 0.38) rIdx = 0;
        else if (rW >= 0.38 && rW < 0.68) rIdx = 1;
        else if (rW >= 0.68 && rW <= 0.96) rIdx = 2;

        if (rIdx === -1) {
          diffSrc[bin] = 0;
          validSrc[bin] = 0;
          continue;
        }
        let angW = Math.atan2(vW, uW);
        if (angW < 0) angW += 2 * Math.PI;
        // Nearest-bin lookup (avoids low-pass noise attenuation that would bias SNR against deltaK=0)
        const binW = Math.floor(angW * binScale) % PILOT_BINS;
        const w = this.pilotValidAll[rIdx][binW];
        if (w > 0) {
          diffSrc[bin] = this.pilotDiffAll[rIdx][binW];
          validSrc[bin] = 1.0;
          validCount++;
        } else {
          diffSrc[bin] = 0;
          validSrc[bin] = 0;
        }
      }
    }

    let sumSq = 0;
    let bestShift = 0;
    let bestAbsDot = 0;
    const isFullPilot = validCount === PILOT_BINS;
    const hasEnoughPilot = validCount >= 24;

    for (let shift = 0; shift < PILOT_BINS; shift++) {
      let dot = 0;
      if (isFullPilot) {
        for (let i = 0; i < PILOT_BINS; i++) {
          dot += diffSrc[(i + shift) % PILOT_BINS] * PILOT_TEMPLATE[i];
        }
      } else if (hasEnoughPilot) {
        let sumT = 0;
        let sumW = 0;
        for (let i = 0; i < PILOT_BINS; i++) {
          const idx = (i + shift) % PILOT_BINS;
          const w = validSrc[idx];
          if (w > 0) {
            sumT += PILOT_TEMPLATE[i];
            sumW += w;
          }
        }
        const meanT = sumW > 0 ? sumT / sumW : 0;
        let normT2 = 0;
        for (let i = 0; i < PILOT_BINS; i++) {
          const idx = (i + shift) % PILOT_BINS;
          const w = validSrc[idx];
          if (w > 0) {
            const tc = PILOT_TEMPLATE[i] - meanT;
            dot += diffSrc[idx] * tc;
            normT2 += tc * tc;
          }
        }
        if (normT2 > 0.25) {
          dot /= normT2;
        } else {
          dot = 0;
        }
      }
      outDots[shift] = dot;
      sumSq += dot * dot;
      const absD = Math.abs(dot);
      if (absD > bestAbsDot) {
        bestAbsDot = absD;
        bestShift = shift;
      }
    }

    const rms = Math.sqrt(sumSq / PILOT_BINS) + 1e-6;
    const snr = bestAbsDot / rms;
    this.pilotEvalOut[0] = bestShift;
    this.pilotEvalOut[1] = bestAbsDot;
    this.pilotEvalOut[2] = snr;
    this.pilotEvalOut[3] = sumSq;
  }

  private async processBufferedFrame(ellipse: OrbEllipse, timeMs: number): Promise<FrameTelemetry> {
    this.lastProcessedTimeMs = timeMs;
    this.rsComp.observeFrameTime(timeMs);

    const keepWindowMs = this.slotDurationMs * 2.25;
    while (this.frameCount > 0 && timeMs - this.framePool[this.frameHead].timeMs > keepWindowMs) {
      this.frameHead = (this.frameHead + 1) % MAX_FRAME_BUFFER;
      this.frameCount--;
    }

    const slotMs = this.slotDurationMs;
    const halfSlot = slotMs * 0.5;
    const edgeGuard = Math.min(8, halfSlot * 0.08);
    const rsSkewMs = this.rsComp.getSkewMs();

    // Precompute per-bin vertical ROI offset yFrac ∈ [-0.5, +0.5] with projective foreshortening
    const cosPhi = Math.cos(ellipse.phi);
    const sinPhi = Math.sin(ellipse.phi);
    const appliedK = Math.max(-0.5, Math.min(0.5, Number.isFinite(ellipse.projK) ? ellipse.projK! : 0));
    const hasAppliedProj = Math.abs(appliedK) > 1e-4;
    const s1k2App = hasAppliedProj ? Math.sqrt(Math.max(1e-6, 1 - appliedK * appliedK)) : 1.0;
    const invRoi = 1 / ROI_SIZE;
    for (let r = 0; r < 3; r++) {
      const rMid = 0.5 * (RING_SPECS[r].rMin + RING_SPECS[r].rMax);
      const yOut = this.binYFrac[r];
      for (let bin = 0; bin < PILOT_BINS; bin++) {
        const theta = ((bin + 0.5) / PILOT_BINS) * 2 * Math.PI;
        const u = rMid * Math.cos(theta);
        const v = rMid * Math.sin(theta);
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
      this.q2All[r].fill(0);
      this.q3All[r].fill(0);
      this.q0AllW[r].fill(0);
      this.q1AllW[r].fill(0);
      this.q2AllW[r].fill(0);
      this.q3AllW[r].fill(0);
      this.firstSum[r].fill(0);
      this.firstW[r].fill(0);
      this.secondSum[r].fill(0);
      this.secondW[r].fill(0);
    }

    let q0c = 0;
    let q1c = 0;
    let q2c = 0;
    let q3c = 0;

    for (let k = 0; k < this.frameCount; k++) {
      const f = this.framePool[(this.frameHead + k) % MAX_FRAME_BUFFER];
      const baseAge = timeMs - f.timeMs;
      if (baseAge < -rsSkewMs || baseAge > 2 * slotMs + rsSkewMs) continue;

      if (baseAge >= 0 && baseAge < halfSlot - edgeGuard) q0c++;
      else if (baseAge > halfSlot + edgeGuard && baseAge < slotMs - edgeGuard) q1c++;
      else if (baseAge > slotMs + edgeGuard && baseAge < 1.5 * slotMs - edgeGuard) q2c++;
      else if (baseAge > 1.5 * slotMs + edgeGuard && baseAge <= 2 * slotMs - edgeGuard * 0.5) q3c++;

      for (let r = 0; r < 3; r++) {
        const src = f.ringSignals[r];
        const srcW = f.ringWeights[r];
        const yFrac = this.binYFrac[r];
        const q0 = this.q0All[r], q0W = this.q0AllW[r];
        const q1 = this.q1All[r], q1W = this.q1AllW[r];
        const q2 = this.q2All[r], q2W = this.q2AllW[r];
        const q3 = this.q3All[r], q3W = this.q3AllW[r];
        const sSum = this.secondSum[r], sW = this.secondW[r];
        const fSum = this.firstSum[r], fW = this.firstW[r];

        for (let i = 0; i < PILOT_BINS; i++) {
          const w = srcW[i];
          if (w <= 0) continue;
          // Bounded rolling-shutter row-time compensation
          const age = baseAge - yFrac[i] * rsSkewMs;
          if (age < -rsSkewMs || age > 2 * slotMs) continue;

          const sigW = src[i] * w;
          if (age < halfSlot - edgeGuard) {
            q0[i] += sigW;
            q0W[i] += w;
            sSum[i] += sigW;
            sW[i] += w;
          } else if (age > halfSlot + edgeGuard && age < slotMs - edgeGuard) {
            q1[i] += sigW;
            q1W[i] += w;
            fSum[i] += sigW;
            fW[i] += w;
          } else if (age > slotMs + edgeGuard && age < 1.5 * slotMs - edgeGuard) {
            q2[i] += sigW;
            q2W[i] += w;
          } else if (age > 1.5 * slotMs + edgeGuard && age <= 2 * slotMs - edgeGuard * 0.5) {
            q3[i] += sigW;
            q3W[i] += w;
          }
        }
      }
    }

    if (q0c === 0 || q1c === 0 || q2c === 0 || q3c === 0) {
        this.pllTracker.resetCrossing();
      return {
        ellipse,
        rotationDeg: (wrapAngle(this.lockedThetaRad) * 180) / Math.PI,
        pilotSnr: 0,
        pilotLocked: this.pilotLocked,
        slotFired: false,
        assembler: this.assembler.getStatus(),
        zoneDiffs: this.emptyDiff,
        pilotRingDiff: this.emptyPilot,
      };
    }

    // Balanced half-slot averaging across all 3 rings
    for (let r = 0; r < 3; r++) {
      const q0 = this.q0All[r], q0W = this.q0AllW[r];
      const q1 = this.q1All[r], q1W = this.q1AllW[r];
      const q2 = this.q2All[r], q2W = this.q2AllW[r];
      const q3 = this.q3All[r], q3W = this.q3AllW[r];
      const pOut = this.pilotDiffAll[r];
      const vOut = this.pilotValidAll[r];
      for (let i = 0; i < PILOT_BINS; i++) {
        const w0 = q0W[i], w1 = q1W[i], w2 = q2W[i], w3 = q3W[i];
        if (w0 > 0 && w1 > 0 && w2 > 0 && w3 > 0) {
          const currMean = 0.5 * (q0[i] / w0 + q1[i] / w1);
          const prevMean = 0.5 * (q2[i] / w2 + q3[i] / w3);
          pOut[i] = prevMean - currMean;
          vOut[i] = 1.0;
        } else {
          pOut[i] = 0;
          vOut[i] = 0;
        }
      }
    }
    this.pilotDiff.set(this.pilotDiffAll[1]);

    // Stage B: Hybrid Projective Boost Search (resolves 2-fold tilt-sign duality + vanishing line)
    let bestDeltaK = 0;
    let sumSq = 0;

    const maxPhysK = Math.min(
      0.35,
      0.72 * Math.sqrt(Math.max(0, 1 - ellipse.aspectRatio * ellipse.aspectRatio))
    );

    if (maxPhysK >= 0.05) {
      if (this.geomTracker.getProjKConfidence() < 0.5) {
        // Acquisition sweep over physically plausible total projective boosts with EMA smoothing
        let bestGridIdx = 6; // deltaK = 0
        let bestGridScore = -1;
        let bestSnrForLock = 0;
        for (let g = 0; g < PROJ_GRID_DELTAS.length; g++) {
          const dk = PROJ_GRID_DELTAS[g];
          if (Math.abs(composeProjectiveBoost(appliedK, dk)) > maxPhysK) continue;
          this.evalPilotForDeltaK(dk, cosPhi, sinPhi, this.candDots);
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
        bestDeltaK = PROJ_GRID_DELTAS[bestGridIdx];
        this.evalPilotForDeltaK(bestDeltaK, cosPhi, sinPhi, this.rawDots);
        const finalAbsDot = this.pilotEvalOut[1];
        sumSq = this.pilotEvalOut[3];
        if (bestSnrForLock > 1.55 && finalAbsDot > 0.015) {
          const prevConf = this.geomTracker.getProjKConfidence();
          const lockedK = this.geomTracker.updateProjK(appliedK, bestDeltaK, bestSnrForLock);
          ellipse.projK = lockedK;
          if (prevConf < 0.5 && Math.abs(lockedK) > 0.06) {
            // Gently damp pre-rectification rotation EMA without zeroing on a zero-crossing frame
            for (let s = 0; s < PILOT_BINS; s++) this.rotationPowerEma[s] *= 0.35;
          }
        }
      } else {
        // Locked fine tracking over {-0.03, 0, +0.03}
        let bestScore = -1;
        let bestSnr = 0;
        for (let g = 0; g < PROJ_REFINE_DELTAS.length; g++) {
          const dk = PROJ_REFINE_DELTAS[g];
          if (dk !== 0 && Math.abs(composeProjectiveBoost(appliedK, dk)) > maxPhysK) continue;
          this.evalPilotForDeltaK(dk, cosPhi, sinPhi, this.candDots);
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
        this.evalPilotForDeltaK(bestDeltaK, cosPhi, sinPhi, this.rawDots);
        sumSq = this.pilotEvalOut[3];
        if (bestDeltaK !== 0 && bestSnr > 1.65) {
          ellipse.projK = this.geomTracker.updateProjK(appliedK, bestDeltaK, bestSnr);
        }
      }
    } else {
      this.evalPilotForDeltaK(0, cosPhi, sinPhi, this.rawDots);
      sumSq = this.pilotEvalOut[3];
    }

    // Update true projected center (u=0, v=0) on telemetry
    projectiveTrueCenter(ellipse.cx, ellipse.cy, ellipse.b, ellipse.phi, ellipse.projK ?? 0, this.trueCtrOut);
    ellipse.trueCx = this.trueCtrOut[0];
    ellipse.trueCy = this.trueCtrOut[1];

    for (let shift = 0; shift < PILOT_BINS; shift++) {
      const d = this.rawDots[shift];
      this.rotationPowerEma[shift] = 0.85 * this.rotationPowerEma[shift] + 0.15 * (d * d);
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

    for (let r = 0; r < 3; r++) {
      const dst = this.dataRingDiffs[r];
      const dstW = this.dataRingWeights[r];
      const f1 = this.firstSum[r];
      const f1W = this.firstW[r];
      const f2 = this.secondSum[r];
      const f2W = this.secondW[r];
      for (let i = 0; i < PILOT_BINS; i++) {
        if (f1W[i] > 0 && f2W[i] > 0) {
          dst[i] = f1[i] / f1W[i] - f2[i] / f2W[i];
          dstW[i] = Math.min(1, Math.min(f1W[i] / q1c, f2W[i] / q0c));
        } else {
          dst[i] = 0;
          dstW[i] = 0;
        }
      }
    }

    this.poolBinsToZonesZeroGc(candidateTheta, bestDeltaK, cosPhi, sinPhi);

    // 2.5 Hz Complex DFT observation over sliding 2*slotMs window (zero-GC circular buffer)
    const signedDot = this.rawDots[bestShift];
    const pIdx = (this.pllHead + this.pllCount) % MAX_FRAME_BUFFER;
    if (this.pllCount === MAX_FRAME_BUFFER) {
      this.pllHead = (this.pllHead + 1) % MAX_FRAME_BUFFER;
    } else {
      this.pllCount++;
    }
    this.pllTimeBuf[pIdx] = timeMs;
    this.pllDotBuf[pIdx] = signedDot;

    const pllWindowMs = slotMs * 2.0;
    while (this.pllCount > 0 && timeMs - this.pllTimeBuf[this.pllHead] > pllWindowMs) {
      this.pllHead = (this.pllHead + 1) % MAX_FRAME_BUFFER;
      this.pllCount--;
    }

    let pllRe = 0;
    let pllIm = 0;
    const omega = Math.PI / slotMs;
    for (let k = 0; k < this.pllCount; k++) {
      const idx = (this.pllHead + k) % MAX_FRAME_BUFFER;
      const tau = this.pllTimeBuf[idx] - timeMs;
      const ang = omega * tau;
      const d = this.pllDotBuf[idx];
      pllRe += d * Math.cos(ang);
      pllIm -= d * Math.sin(ang);
    }
    const pllN = Math.max(1, this.pllCount);
    pllRe /= pllN;
    pllIm /= pllN;
    const pllMag = Math.hypot(pllRe, pllIm);

    // Decoupled 2-state phase-wrapped [φ, ω] PLL
    const minPllMag = 0.008;
    const slotFired = this.pllTracker.step(
      timeMs,
      pllRe,
      pllIm,
      pllMag,
      this.pllCount,
      minPllMag,
      this.pllStepOut
    );

    if (slotFired) {
      this.lockedThetaRad = candidateTheta;
      this.pilotLocked = true;

      const alpha = this.pllStepOut[1];
      const slotRingIdx = (this.softSlotHead + this.softSlotCount) % MAX_SOFT_SLOT_RING;
      if (this.softSlotCount === MAX_SOFT_SLOT_RING) {
        this.softSlotHead = (this.softSlotHead + 1) % MAX_SOFT_SLOT_RING;
      } else {
        this.softSlotCount++;
      }
      const soft24 = this.softSlotPool[slotRingIdx];
      for (const dz of DATA_ZONE_LIST) {
        soft24[dz.dataBitIndex] =
          (1 - alpha) * this.prevZoneDiffs[dz.id] + alpha * this.zoneDiffs[dz.id];
      }

      const st = await this.assembler.pushSoftSlot(soft24);

      if (!st.complete && this.softSlotCount >= 16) {
        const n = this.softSlotCount;
        const periodCount = st.totalBlocks > 0 ? 1 : UNLOCKED_CAROUSEL_PERIODS.length;
        for (let p = 0; p < periodCount; p++) {
          const period = st.totalBlocks > 0 ? st.totalBlocks * 8 : UNLOCKED_CAROUSEL_PERIODS[p];
          if (period >= 8 && n >= period + 8) {
            this.avgSoft192.fill(0);
            for (let s = 0; s < 8; s++) {
              let passes = 0;
              for (let rel = n - 8 + s; rel >= 0 && passes < 4; rel -= period) {
                const vec = this.softSlotPool[(this.softSlotHead + rel) % MAX_SOFT_SLOT_RING];
                const base = s * 24;
                for (let b = 0; b < 24; b++) this.avgSoft192[base + b] += vec[b];
                passes++;
              }
            }
            const ok = await this.assembler.tryDecodeSoftWindow(this.avgSoft192);
            if (ok) break;
          }
        }
      }
    }

    this.prevZoneDiffs.set(this.zoneDiffs);

    return {
      ellipse,
      rotationDeg: (wrapAngle(this.pilotLocked ? this.lockedThetaRad : candidateTheta) * 180) / Math.PI,
      pilotSnr: Math.max(0, snr),
      pilotLocked: this.pilotLocked,
      slotFired,
      assembler: this.assembler.getStatus(),
      zoneDiffs: this.zoneDiffs,
      pilotRingDiff: this.pilotDiff,
    };
  }
}
