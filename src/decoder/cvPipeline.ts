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
import { POLAR_HEIGHT, POLAR_WIDTH } from './glUnwarp.ts';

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
const midXScratch = new Float32Array(RIM_RAYS);
const midYScratch = new Float32Array(RIM_RAYS);
const radRatioScratch = new Float32Array(RIM_RAYS);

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

  // 4-step IRLS algebraic center + centered-ellipse rim fit (immune to glare holes & tilt eccentricity)
  let validRimCount = 0;
  for (let k = 0; k < RIM_RAYS; k++) {
    if (rimValid[k]) {
      midXScratch[k] = 1.0; // reuse as IRLS weight
      validRimCount++;
    } else {
      midXScratch[k] = 0.0;
    }
  }

  if (validRimCount >= 14) {
    let fitCx = cx;
    let fitCy = cy;
    let fitR = 0.5 * (a + b);
    let circleOk = false;

    for (let iter = 0; iter < 4; iter++) {
      // Solve 3x3 normal equations for 2*x*cx + 2*y*cy + c = x^2 + y^2 (shifted by coarse cx,cy for numerical stability)
      let sXX = 0, sXY = 0, sX = 0, sYY = 0, sY = 0, sW = 0;
      let b0 = 0, b1 = 0, b2 = 0;
      for (let k = 0; k < RIM_RAYS; k++) {
        const w = midXScratch[k];
        if (w <= 0) continue;
        const x = rimX[k] - cx;
        const y = rimY[k] - cy;
        const r2 = x * x + y * y;
        const x2 = 2 * x;
        const y2 = 2 * y;
        sXX += w * x2 * x2;
        sXY += w * x2 * y2;
        sX += w * x2;
        sYY += w * y2 * y2;
        sY += w * y2;
        sW += w;
        b0 += w * x2 * r2;
        b1 += w * y2 * r2;
        b2 += w * r2;
      }
      if (sW < 8) break;

      const det =
        sXX * (sYY * sW - sY * sY) -
        sXY * (sXY * sW - sY * sX) +
        sX * (sXY * sY - sYY * sX);
      if (Math.abs(det) < 1e-6) break;

      const invDet = 1 / det;
      const solCx =
        (b0 * (sYY * sW - sY * sY) -
          sXY * (b1 * sW - sY * b2) +
          sX * (b1 * sY - sYY * b2)) *
        invDet;
      const solCy =
        (sXX * (b1 * sW - sY * b2) -
          b0 * (sXY * sW - sY * sX) +
          sX * (sXY * b2 - b1 * sX)) *
        invDet;
      const solC =
        (sXX * (sYY * b2 - b1 * sY) -
          sXY * (sXY * b2 - b1 * sX) +
          b0 * (sXY * sY - sYY * sX)) *
        invDet;

      const rSq = solC + solCx * solCx + solCy * solCy;
      if (rSq < 64 || rSq > size * size * 0.36) break;
      fitCx = cx + solCx;
      fitCy = cy + solCy;
      fitR = Math.sqrt(rSq);
      circleOk = true;

      // Fit centered ellipse Q on current weighted inliers so perspective tilt eccentricity
      // does not inflate MAD and mask inward glare outliers.
      let qm00 = 0, qm01 = 0, qm02 = 0, qm11 = 0, qm12 = 0, qm22 = 0;
      let qr0 = 0, qr1 = 0, qr2 = 0;
      let qW = 0;
      for (let k = 0; k < RIM_RAYS; k++) {
        const w = midXScratch[k];
        if (w <= 0.15) continue;
        const dx = (rimX[k] - fitCx) / fitR;
        const dy = (rimY[k] - fitCy) / fitR;
        const f0 = dx * dx;
        const f1 = 2 * dx * dy;
        const f2 = dy * dy;
        qm00 += w * f0 * f0;
        qm01 += w * f0 * f1;
        qm02 += w * f0 * f2;
        qm11 += w * f1 * f1;
        qm12 += w * f1 * f2;
        qm22 += w * f2 * f2;
        qr0 += w * f0;
        qr1 += w * f1;
        qr2 += w * f2;
        qW += w;
      }

      let useEllRes = false;
      let eq11 = 1, eq12 = 0, eq22 = 1;
      if (qW >= 8) {
        const qDet =
          qm00 * (qm11 * qm22 - qm12 * qm12) -
          qm01 * (qm01 * qm22 - qm12 * qm02) +
          qm02 * (qm01 * qm12 - qm11 * qm02);
        if (Math.abs(qDet) > 1e-8) {
          const invQd = 1 / qDet;
          const c11 =
            (qr0 * (qm11 * qm22 - qm12 * qm12) -
              qm01 * (qr1 * qm22 - qm12 * qr2) +
              qm02 * (qr1 * qm12 - qm11 * qr2)) *
            invQd;
          const c12 =
            (qm00 * (qr1 * qm22 - qm12 * qr2) -
              qr0 * (qm01 * qm22 - qm12 * qm02) +
              qm02 * (qm01 * qr2 - qr1 * qm02)) *
            invQd;
          const c22 =
            (qm00 * (qm11 * qr2 - qr1 * qm12) -
              qm01 * (qm01 * qr2 - qr1 * qm02) +
              qr0 * (qm01 * qm12 - qm11 * qm02)) *
            invQd;
          const tr = c11 + c22;
          const df = c11 - c22;
          const ds = Math.sqrt(df * df + 4 * c12 * c12);
          const eMin = 0.5 * (tr - ds);
          const eMax = 0.5 * (tr + ds);
          if (eMin > 0.25 && eMax < 4.0) {
            eq11 = c11;
            eq12 = c12;
            eq22 = c22;
            useEllRes = true;
          }
        }
      }

      // Update IRLS weights: glare holes pull rim points inward (negative residual)
      let resN = 0;
      for (let k = 0; k < RIM_RAYS; k++) {
        if (!rimValid[k]) continue;
        if (useEllRes) {
          const dx = (rimX[k] - fitCx) / fitR;
          const dy = (rimY[k] - fitCy) / fitR;
          const quad = Math.max(0, eq11 * dx * dx + 2 * eq12 * dx * dy + eq22 * dy * dy);
          midYScratch[k] = (Math.sqrt(quad) - 1.0) * fitR;
        } else {
          const rk = Math.hypot(rimX[k] - fitCx, rimY[k] - fitCy);
          midYScratch[k] = rk - fitR;
        }
        radRatioScratch[resN++] = Math.abs(midYScratch[k]);
      }
      insertionSortInPlace(radRatioScratch, resN);
      const mad = Math.max(1.2, 1.4826 * medianSorted(radRatioScratch, resN));
      for (let k = 0; k < RIM_RAYS; k++) {
        if (!rimValid[k]) continue;
        const err = midYScratch[k];
        // Stricter cutoff on inward glare-pulled points than outward rim points
        const scaleCut = err < 0 ? 1.8 * mad : 3.5 * mad;
        const u = err / scaleCut;
        if (Math.abs(u) >= 1) {
          midXScratch[k] = 0;
        } else {
          const t = 1 - u * u;
          midXScratch[k] = t * t;
        }
      }
    }

    if (circleOk && fitCx > 8 && fitCx < size - 8 && fitCy > 8 && fitCy < size - 8) {
      // Fit centered ellipse Q11*dx^2 + 2*Q12*dx*dy + Q22*dy^2 = 1 on the clean IRLS rim inliers
      let m00 = 0, m01 = 0, m02 = 0, m11 = 0, m12 = 0, m22 = 0;
      let rhs0 = 0, rhs1 = 0, rhs2 = 0;
      let inlierW = 0;
      for (let k = 0; k < RIM_RAYS; k++) {
        const w = midXScratch[k];
        if (w <= 0.15) continue;
        const dx = (rimX[k] - fitCx) / fitR;
        const dy = (rimY[k] - fitCy) / fitR;
        const f0 = dx * dx;
        const f1 = 2 * dx * dy;
        const f2 = dy * dy;
        m00 += w * f0 * f0;
        m01 += w * f0 * f1;
        m02 += w * f0 * f2;
        m11 += w * f1 * f1;
        m12 += w * f1 * f2;
        m22 += w * f2 * f2;
        rhs0 += w * f0;
        rhs1 += w * f1;
        rhs2 += w * f2;
        inlierW += w;
      }

      if (inlierW >= 8) {
        const detQ =
          m00 * (m11 * m22 - m12 * m12) -
          m01 * (m01 * m22 - m12 * m02) +
          m02 * (m01 * m12 - m11 * m02);
        if (Math.abs(detQ) > 1e-8) {
          const invQ = 1 / detQ;
          const q11 =
            (rhs0 * (m11 * m22 - m12 * m12) -
              m01 * (rhs1 * m22 - m12 * rhs2) +
              m02 * (rhs1 * m12 - m11 * rhs2)) *
            invQ;
          const q12 =
            (m00 * (rhs1 * m22 - m12 * rhs2) -
              rhs0 * (m01 * m22 - m12 * m02) +
              m02 * (m01 * rhs2 - rhs1 * m02)) *
            invQ;
          const q22 =
            (m00 * (m11 * rhs2 - rhs1 * m12) -
              m01 * (m01 * rhs2 - rhs1 * m02) +
              rhs0 * (m01 * m12 - m11 * m02)) *
            invQ;

          const qTr = q11 + q22;
          const qDf = q11 - q22;
          const qDs = Math.sqrt(qDf * qDf + 4 * q12 * q12);
          const eigMin = 0.5 * (qTr - qDs);
          const eigMax = 0.5 * (qTr + qDs);
          if (eigMin > 0.25 && eigMax < 4.0) {
            const refA = Math.min(size * 0.49, fitR / Math.sqrt(eigMin));
            const refB = Math.min(size * 0.49, fitR / Math.sqrt(eigMax));
            // Major axis corresponds to eigMin (smallest eigenvalue of Q)
            const refPhi = 0.5 * Math.atan2(2 * q12, q11 - q22) + Math.PI * 0.5;
            cx = fitCx;
            cy = fitCy;
            a = refA;
            b = refB;
            phi = refPhi;
          }
        }
      }
    }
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

  // Preallocated temporal accumulation scratch
  private readonly q0Pilot = new Float32Array(PILOT_BINS);
  private readonly q1Pilot = new Float32Array(PILOT_BINS);
  private readonly q2Pilot = new Float32Array(PILOT_BINS);
  private readonly q3Pilot = new Float32Array(PILOT_BINS);
  private readonly q0PilotW = new Float32Array(PILOT_BINS);
  private readonly q1PilotW = new Float32Array(PILOT_BINS);
  private readonly q2PilotW = new Float32Array(PILOT_BINS);
  private readonly q3PilotW = new Float32Array(PILOT_BINS);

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
  private readonly pilotValidW = new Float32Array(PILOT_BINS);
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
  private prevPllReIm = 0;
  private lastSlotFireMs = -1e9;

  private readonly softSlotPool: Float32Array[] = [];
  private softSlotCount = 0;
  private softSlotHead = 0;
  private readonly avgSoft192 = new Float32Array(192);

  private lockedThetaRad = 0;
  private pilotLocked = false;

  constructor(slotDurationMs = DEFAULT_SLOT_DURATION_MS) {
    this.slotDurationMs = slotDurationMs;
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
    this.prevPllReIm = 0;
    this.prevZoneDiffs.fill(0);
    this.lastSlotFireMs = -1e9;
    this.softSlotCount = 0;
    this.softSlotHead = 0;
    this.lockedThetaRad = 0;
    this.pilotLocked = false;
    this.lastProcessedTimeMs = -Infinity;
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
    const im00 = c * c * invA + s * s * invB;
    const im01 = c * s * (invA - invB);
    const im11 = s * s * invA + c * c * invB;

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
        const u = im00 * dx + im01 * dy;
        const v = im01 * dx + im11 * dy;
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

  private poolBinsToZonesZeroGc(theta0Rad: number): void {
    this.zoneDiffs.fill(0);
    this.zoneWeightSums.fill(0);
    this.zoneTotalBins.fill(0);

    for (let rIdx = 0; rIdx < 3; rIdx++) {
      const spec = RING_SPECS[rIdx];
      const rMid = 0.5 * (spec.rMin + spec.rMax);
      const bins = this.dataRingDiffs[rIdx];
      const bWeights = this.dataRingWeights[rIdx];
      for (let bin = 0; bin < PILOT_BINS; bin++) {
        const theta = ((bin + 0.5) / PILOT_BINS) * 2 * Math.PI;
        const u = rMid * Math.cos(theta);
        const v = rMid * Math.sin(theta);
        const zIdx = sampleZoneIndex(u, v, theta0Rad, 0.14);
        if (zIdx >= 0) {
          this.zoneTotalBins[zIdx] += 1;
          const w = bWeights[bin];
          if (w > 0) {
            this.zoneDiffs[zIdx] += bins[bin] * w;
            this.zoneWeightSums[zIdx] += w;
          }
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
    const ellipse = fitOrbEllipse(rgba, size);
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

    const frame = this.allocFrameSlot(timeMs);
    this.unpackPolarFrameRobust(polarRgba, frame);
    return this.processBufferedFrame(ellipse, timeMs);
  }

  private async processBufferedFrame(ellipse: OrbEllipse, timeMs: number): Promise<FrameTelemetry> {
    this.lastProcessedTimeMs = timeMs;
    const keepWindowMs = this.slotDurationMs * 2.25;
    while (this.frameCount > 0 && timeMs - this.framePool[this.frameHead].timeMs > keepWindowMs) {
      this.frameHead = (this.frameHead + 1) % MAX_FRAME_BUFFER;
      this.frameCount--;
    }

    const slotMs = this.slotDurationMs;
    const halfSlot = slotMs * 0.5;
    const edgeGuard = Math.min(8, halfSlot * 0.08);

    this.q0Pilot.fill(0);
    this.q1Pilot.fill(0);
    this.q2Pilot.fill(0);
    this.q3Pilot.fill(0);
    this.q0PilotW.fill(0);
    this.q1PilotW.fill(0);
    this.q2PilotW.fill(0);
    this.q3PilotW.fill(0);
    for (let r = 0; r < 3; r++) {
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
      const age = timeMs - f.timeMs;
      if (age < 0 || age > 2 * slotMs) continue;

      const pSrc = f.ringSignals[1];
      const pW = f.ringWeights[1];
      if (age < halfSlot - edgeGuard) {
        for (let i = 0; i < PILOT_BINS; i++) {
          const w = pW[i];
          if (w > 0) {
            this.q0Pilot[i] += pSrc[i] * w;
            this.q0PilotW[i] += w;
          }
        }
        for (let r = 0; r < 3; r++) {
          const dst = this.secondSum[r];
          const dstW = this.secondW[r];
          const src = f.ringSignals[r];
          const srcW = f.ringWeights[r];
          for (let i = 0; i < PILOT_BINS; i++) {
            const w = srcW[i];
            if (w > 0) {
              dst[i] += src[i] * w;
              dstW[i] += w;
            }
          }
        }
        q0c++;
      } else if (age > halfSlot + edgeGuard && age < slotMs - edgeGuard) {
        for (let i = 0; i < PILOT_BINS; i++) {
          const w = pW[i];
          if (w > 0) {
            this.q1Pilot[i] += pSrc[i] * w;
            this.q1PilotW[i] += w;
          }
        }
        for (let r = 0; r < 3; r++) {
          const dst = this.firstSum[r];
          const dstW = this.firstW[r];
          const src = f.ringSignals[r];
          const srcW = f.ringWeights[r];
          for (let i = 0; i < PILOT_BINS; i++) {
            const w = srcW[i];
            if (w > 0) {
              dst[i] += src[i] * w;
              dstW[i] += w;
            }
          }
        }
        q1c++;
      } else if (age > slotMs + edgeGuard && age < 1.5 * slotMs - edgeGuard) {
        for (let i = 0; i < PILOT_BINS; i++) {
          const w = pW[i];
          if (w > 0) {
            this.q2Pilot[i] += pSrc[i] * w;
            this.q2PilotW[i] += w;
          }
        }
        q2c++;
      } else if (age > 1.5 * slotMs + edgeGuard && age <= 2 * slotMs - edgeGuard * 0.5) {
        for (let i = 0; i < PILOT_BINS; i++) {
          const w = pW[i];
          if (w > 0) {
            this.q3Pilot[i] += pSrc[i] * w;
            this.q3PilotW[i] += w;
          }
        }
        q3c++;
      }
    }

    if (q0c === 0 || q1c === 0 || q2c === 0 || q3c === 0) {
      this.prevPllReIm = 0;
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

    // Balanced half-slot averaging (weighted by glare-free reliability)
    let validPilotBinCount = 0;
    for (let i = 0; i < PILOT_BINS; i++) {
      const w0 = this.q0PilotW[i];
      const w1 = this.q1PilotW[i];
      const w2 = this.q2PilotW[i];
      const w3 = this.q3PilotW[i];
      if (w0 > 0 && w1 > 0 && w2 > 0 && w3 > 0) {
        const currMean = 0.5 * (this.q0Pilot[i] / w0 + this.q1Pilot[i] / w1);
        const prevMean = 0.5 * (this.q2Pilot[i] / w2 + this.q3Pilot[i] / w3);
        this.pilotDiff[i] = prevMean - currMean;
        this.pilotValidW[i] = 1.0;
        validPilotBinCount++;
      } else {
        this.pilotDiff[i] = 0;
        this.pilotValidW[i] = 0;
      }
    }

    // Glare-masked normalized 1D circular cross-correlation over 72 shifts
    // Prevents occluded/glared pilot lobes from biasing rotation lock away from the true angle
    let sumSq = 0;
    const isFullPilot = validPilotBinCount === PILOT_BINS;
    const hasEnoughPilot = validPilotBinCount >= 24;
    for (let shift = 0; shift < PILOT_BINS; shift++) {
      let dot = 0;
      if (isFullPilot) {
        for (let i = 0; i < PILOT_BINS; i++) {
          dot += this.pilotDiff[(i + shift) % PILOT_BINS] * PILOT_TEMPLATE[i];
        }
      } else if (hasEnoughPilot) {
        let sumT = 0;
        let sumW = 0;
        for (let i = 0; i < PILOT_BINS; i++) {
          const idx = (i + shift) % PILOT_BINS;
          const w = this.pilotValidW[idx];
          if (w > 0) {
            sumT += PILOT_TEMPLATE[i];
            sumW += w;
          }
        }
        const meanT = sumW > 0 ? sumT / sumW : 0;
        let normT2 = 0;
        for (let i = 0; i < PILOT_BINS; i++) {
          const idx = (i + shift) % PILOT_BINS;
          const w = this.pilotValidW[idx];
          if (w > 0) {
            const tc = PILOT_TEMPLATE[i] - meanT;
            dot += this.pilotDiff[idx] * tc;
            normT2 += tc * tc;
          }
        }
        if (normT2 > 0.25) {
          // Unbiased amplitude gain matching full-pilot unit-norm projection (no step jump)
          dot /= normT2;
        } else {
          dot = 0;
        }
      }
      this.rawDots[shift] = dot;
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
          dstW[i] = Math.min(f1W[i] / q1c, f2W[i] / q0c);
        } else {
          dst[i] = 0;
          dstW[i] = 0;
        }
      }
    }

    this.poolBinsToZonesZeroGc(candidateTheta);

    // 2.5 Hz Complex PLL over sliding 2*slotMs window (zero-GC circular buffer)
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
    const currReIm = pllRe * pllIm;

    let slotFired = false;
    const minPllMag = 0.008;
    const refractoryMs = slotMs * 0.72;

    if (
      this.pllCount >= 6 &&
      pllMag > minPllMag &&
      this.prevPllReIm <= 0 &&
      currReIm > 0 &&
      timeMs - this.lastSlotFireMs >= refractoryMs
    ) {
      this.lockedThetaRad = candidateTheta;
      this.pilotLocked = true;
      this.lastSlotFireMs = timeMs;
      slotFired = true;

      const span = currReIm - this.prevPllReIm;
      const alpha = span > 1e-12 ? Math.max(0, Math.min(1, -this.prevPllReIm / span)) : 0.5;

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

    this.prevPllReIm = currReIm;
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
