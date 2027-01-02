import {
  fitEllipseHalirFlusserIrls,
  HF_OUT_A,
  HF_OUT_B,
  HF_OUT_CX,
  HF_OUT_CY,
  HF_OUT_LEN,
  HF_OUT_PHI,
} from './geometry.ts';

/** Side of the square camera crop used for finding the orb. */
export const ROI_SIZE = 128;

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
}

interface FittedOrb extends OrbEllipse {
  /** Fraction of rim rays that agree with the fitted ellipse. */
  fitQuality: number;
}

const RIM_RAYS = 36; // 10 degree angular rays for glare-immune outer-rim refinement
const BG_SCRATCH_CAP = 256;
const bgRScratch = new Float32Array(BG_SCRATCH_CAP);
const bgGScratch = new Float32Array(BG_SCRATCH_CAP);
const bgBScratch = new Float32Array(BG_SCRATCH_CAP);
const bgOrder: number[] = [];
const rimX = new Float32Array(RIM_RAYS);
const rimY = new Float32Array(RIM_RAYS);
const rimValid = new Uint8Array(RIM_RAYS);
const hfOutScratch = new Float64Array(HF_OUT_LEN);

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

  const minRawW = 5;
  if (!isDarkBg) {
    // Reject soft non-clipped desaturated glare on Light Mode
    if (lum > Math.max(210, bgLum * 0.90) && chroma < 22) return 0;
    const dR = bgR - r;
    const dG = bgG - g;
    const dB = bgB - b;
    // Blue cloud absorbs R (and moderately G) relative to warm/neutral background, regardless of AWB
    const rawW = Math.max(dR - dB, 0.75 * dR + 0.25 * dG - dB) - 9;
    if (rawW <= minRawW) return 0;
    return rawW < 20 ? rawW : 20;
  } else {
    if (lum < 10) return 0;
    const dR = r - bgR;
    const dG = g - bgG;
    const dB = b - bgB;
    const rawW = Math.max(dB - 0.55 * dR, 0.65 * dB + 0.35 * dG - 0.55 * dR) - 9;
    if (rawW <= minRawW) return 0;
    return rawW < 20 ? rawW : 20;
  }
}

function rimAgreement(cx: number, cy: number, a: number, b: number, phi: number): number {
  const c = Math.cos(phi);
  const s = Math.sin(phi);
  let ok = 0;
  for (let k = 0; k < RIM_RAYS; k++) {
    if (!rimValid[k]) continue;
    const dx = rimX[k] - cx;
    const dy = rimY[k] - cy;
    const r = Math.hypot((c * dx + s * dy) / a, (-s * dx + c * dy) / b);
    if (Math.abs(r - 1) < 0.07) ok++;
  }
  return ok / RIM_RAYS;
}

/** Median colour of the bg samples with brightness rank in [from, to). */
function backgroundSlice(n: number, from: number, to: number): [number, number, number] {
  const lo = Math.floor(n * from);
  const hi = Math.max(lo + 1, Math.floor(n * to));
  const channel = (src: Float32Array) => {
    const v = bgOrder.slice(lo, hi).map((i) => src[i]).sort((x, y) => x - y);
    return v[v.length >> 1];
  };
  return [channel(bgRScratch), channel(bgGScratch), channel(bgBScratch)];
}

/**
 * Finds the orb in a square camera crop.
 *
 * The cloud is recognised by its contrast against the page around it. The crop border may show that
 * page, a desk behind the phone, a reflection or a mix, so the whole border, its bright part and its
 * dark part are tried as background and the one that gives the cleanest ellipse wins. Once the orb is
 * tracked, pass the last ellipse as `previous`: its surroundings then give the background directly.
 */
export function fitOrbEllipse(
  rgba: Uint8ClampedArray,
  size = ROI_SIZE,
  previous: OrbEllipse | null = null
): OrbEllipse {
  let n = 0;
  const sample = (x: number, y: number) => {
    if (n >= BG_SCRATCH_CAP || x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = (Math.round(y) * size + Math.round(x)) * 4;
    bgRScratch[n] = rgba[idx];
    bgGScratch[n] = rgba[idx + 1];
    bgBScratch[n] = rgba[idx + 2];
    n++;
  };

  if (previous?.valid) {
    const c = Math.cos(previous.phi);
    const s = Math.sin(previous.phi);
    for (let i = 0; i < 96; i++) {
      const ang = (i / 48) * Math.PI;
      const ex = previous.a * (i < 48 ? 1.12 : 1.22) * Math.cos(ang);
      const ey = previous.b * (i < 48 ? 1.12 : 1.22) * Math.sin(ang);
      sample(previous.cx + c * ex - s * ey, previous.cy + s * ex + c * ey);
    }
    if (n >= 48) {
      sortByBrightness(n);
      const fit = fitAgainst(rgba, size, ...backgroundSlice(n, 0, 1));
      if (fit.valid && fit.fitQuality >= 0.6) return fit;
    }
    n = 0;
  }

  const margin = 2;
  const step = Math.max(2, Math.floor(size / 32));
  for (let i = margin; i < size - margin; i += step) {
    sample(i, margin);
    sample(i, size - 1 - margin);
    sample(margin, i);
    sample(size - 1 - margin, i);
  }
  sortByBrightness(n);
  let best = fitAgainst(rgba, size, ...backgroundSlice(n, 0, 1));
  if (best.valid && best.fitQuality >= 0.85) return best;
  for (const [from, to] of [[0.7, 1], [0, 0.3]]) {
    const fit = fitAgainst(rgba, size, ...backgroundSlice(n, from, to));
    if (fit.valid && (!best.valid || fit.fitQuality > best.fitQuality + 0.05)) best = fit;
  }
  return best.fitQuality >= 0.3 ? best : { ...best, valid: false };
}

function sortByBrightness(n: number): void {
  bgOrder.length = 0;
  for (let i = 0; i < n; i++) bgOrder.push(i);
  const lum = (i: number) => bgRScratch[i] + 2 * bgGScratch[i] + bgBScratch[i];
  bgOrder.sort((a, b) => lum(a) - lum(b));
}

/** Ellipse of everything that looks like blue cloud against the given background colour. */
function fitAgainst(
  rgba: Uint8ClampedArray,
  size: number,
  bgR: number,
  bgG: number,
  bgB: number
): FittedOrb {
  const bgLum = 0.2126 * bgR + 0.7152 * bgG + 0.0722 * bgB;
  const isDarkBg = bgLum < 85;

  // 1. Coarse saturated moments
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
      fitQuality: 0,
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

  // 2. Outer-rim refinement (eliminates centroid pull from large localized specular glare holes)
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
    fitQuality: rimAgreement(cx, cy, a, b, phi),
    valid: a >= size * 0.14 && b >= size * 0.1,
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
