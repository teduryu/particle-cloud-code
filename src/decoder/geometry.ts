/**
 * Phase 3: Numerically Stable Conic Fitting & Exact 2-Stage Projective Homography.
 *
 * - Halir & Flusser (1998) partitioned direct least-squares ellipse fit wrapped in
 *   5-iteration asymmetric Sampson-distance IRLS (immune to localized glare holes even
 *   under 35°+ perspective tilt).
 * - Exact 1-parameter projective boost homography along the ellipse minor axis
 *   (mapping the unit circle onto the unit circle with machine-precision invertibility,
 *   resolving the true projected center shift & keystone foreshortening of tilted circles).
 * - Strictly zero-GC: all scratch buffers are preallocated at module scope.
 */

export const HF_OUT_CX = 0;
export const HF_OUT_CY = 1;
export const HF_OUT_A = 2;
export const HF_OUT_B = 3;
export const HF_OUT_PHI = 4;
export const HF_OUT_CONIC_A = 5;
export const HF_OUT_CONIC_B = 6;
export const HF_OUT_CONIC_C = 7;
export const HF_OUT_CONIC_D = 8;
export const HF_OUT_CONIC_E = 9;
export const HF_OUT_CONIC_F = 10;
export const HF_OUT_LEN = 11;

// Preallocated module-level scratch (zero per-frame heap allocations)
const S1 = new Float64Array(9);
const S2 = new Float64Array(9);
const S3 = new Float64Array(9);
const S3Inv = new Float64Array(9);
const TMat = new Float64Array(9);
const PMat = new Float64Array(9);
const MMat = new Float64Array(9);
const MlMat = new Float64Array(9);
const eigRoots = new Float64Array(3);
const nullVec = new Float64Array(3);
const bestA1 = new Float64Array(3);
const a2Vec = new Float64Array(3);

const MAX_IRLS_PTS = 64;
const irlsWeights = new Float64Array(MAX_IRLS_PTS);
const irlsSignedErr = new Float64Array(MAX_IRLS_PTS);
const irlsAbsErr = new Float64Array(MAX_IRLS_PTS);
const hfCandScratch = new Float64Array(HF_OUT_LEN);

function insertionSortF64(arr: Float64Array, n: number): void {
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

function medianSortedF64(arr: Float64Array, n: number): number {
  const mid = n >> 1;
  return (n & 1) === 1 ? arr[mid] : 0.5 * (arr[mid - 1] + arr[mid]);
}

function invert3x3(m: Float64Array, out: Float64Array): boolean {
  const a = m[0], b = m[1], c = m[2];
  const d = m[3], e = m[4], f = m[5];
  const g = m[6], h = m[7], i = m[8];

  const c00 = e * i - f * h;
  const c01 = c * h - b * i;
  const c02 = b * f - c * e;
  const det = a * c00 + b * (f * g - d * i) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-12) return false;

  const inv = 1 / det;
  out[0] = c00 * inv;
  out[1] = c01 * inv;
  out[2] = c02 * inv;
  out[3] = (f * g - d * i) * inv;
  out[4] = (a * i - c * g) * inv;
  out[5] = (c * d - a * f) * inv;
  out[6] = (d * h - e * g) * inv;
  out[7] = (b * g - a * h) * inv;
  out[8] = (a * e - b * d) * inv;
  return true;
}

/**
 * Solve x^3 + c2*x^2 + c1*x + c0 = 0 for all real roots; writes into `out` and returns root count (1 or 3).
 */
function solveCubicRealRoots(c2: number, c1: number, c0: number, out: Float64Array): number {
  const p = c1 - (c2 * c2) / 3;
  const q = (2 * c2 * c2 * c2) / 27 - (c2 * c1) / 3 + c0;
  const disc = 0.25 * q * q + (p * p * p) / 27;
  const shift = -c2 / 3;

  if (disc > 1e-12) {
    const s = Math.sqrt(disc);
    const u = Math.cbrt(-0.5 * q + s);
    const v = Math.cbrt(-0.5 * q - s);
    out[0] = u + v + shift;
    return 1;
  }

  const r = Math.sqrt(Math.max(0, -(p * p * p) / 27));
  if (r < 1e-15) {
    out[0] = shift;
    return 1;
  }
  const cosArg = Math.max(-1, Math.min(1, (-0.5 * q) / r));
  const phi = Math.acos(cosArg);
  const m = 2 * Math.cbrt(r);
  out[0] = m * Math.cos(phi / 3) + shift;
  out[1] = m * Math.cos((phi + 2 * Math.PI) / 3) + shift;
  out[2] = m * Math.cos((phi + 4 * Math.PI) / 3) + shift;
  return 3;
}

/**
 * Compute unit null-space vector of a rank-2 3x3 matrix via largest cross-product of row pairs.
 */
function nullVector3x3(m: Float64Array, out: Float64Array): boolean {
  let bestN2 = -1;
  let bx = 0, by = 0, bz = 0;

  // Pairs (0,1), (0,2), (1,2)
  for (let pair = 0; pair < 3; pair++) {
    const r1 = pair === 2 ? 3 : 0;
    const r2 = pair === 0 ? 3 : 6;
    const vx = m[r1 + 1] * m[r2 + 2] - m[r1 + 2] * m[r2 + 1];
    const vy = m[r1 + 2] * m[r2 + 0] - m[r1 + 0] * m[r2 + 2];
    const vz = m[r1 + 0] * m[r2 + 1] - m[r1 + 1] * m[r2 + 0];
    const n2 = vx * vx + vy * vy + vz * vz;
    if (n2 > bestN2) {
      bestN2 = n2;
      bx = vx;
      by = vy;
      bz = vz;
    }
  }
  if (bestN2 < 1e-24) return false;
  const invN = 1 / Math.sqrt(bestN2);
  out[0] = bx * invN;
  out[1] = by * invN;
  out[2] = bz * invN;
  return true;
}

/**
 * Halir & Flusser (1998) weighted direct least-squares ellipse fit.
 * Writes [cx, cy, a, b, phi, A, B, C, D, E, F] into `out` (length >= 11).
 * Returns true if a valid finite ellipse was found.
 */
export function fitEllipseHalirFlusser(
  xs: Float32Array,
  ys: Float32Array,
  weights: Float64Array,
  count: number,
  out: Float64Array
): boolean {
  let sw = 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < count; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    sw += w;
    mx += w * xs[i];
    my += w * ys[i];
  }
  if (sw < 6) return false;
  mx /= sw;
  my /= sw;

  let varSum = 0;
  for (let i = 0; i < count; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    varSum += w * (dx * dx + dy * dy);
  }
  const sc = Math.sqrt(varSum / sw);
  if (sc < 1e-5) return false;
  const invSc = 1 / sc;

  S1.fill(0);
  S2.fill(0);
  S3.fill(0);

  for (let i = 0; i < count; i++) {
    const w = weights[i];
    if (w <= 0) continue;
    const nx = (xs[i] - mx) * invSc;
    const ny = (ys[i] - my) * invSc;
    const d10 = nx * nx;
    const d11 = nx * ny;
    const d12 = ny * ny;

    // S1 = D1^T W D1
    S1[0] += w * d10 * d10;
    S1[1] += w * d10 * d11;
    S1[2] += w * d10 * d12;
    S1[4] += w * d11 * d11;
    S1[5] += w * d11 * d12;
    S1[8] += w * d12 * d12;

    // S2 = D1^T W D2
    S2[0] += w * d10 * nx;
    S2[1] += w * d10 * ny;
    S2[2] += w * d10;
    S2[3] += w * d11 * nx;
    S2[4] += w * d11 * ny;
    S2[5] += w * d11;
    S2[6] += w * d12 * nx;
    S2[7] += w * d12 * ny;
    S2[8] += w * d12;

    // S3 = D2^T W D2
    S3[0] += w * nx * nx;
    S3[1] += w * nx * ny;
    S3[2] += w * nx;
    S3[4] += w * ny * ny;
    S3[5] += w * ny;
    S3[8] += w;
  }
  S1[3] = S1[1]; S1[6] = S1[2]; S1[7] = S1[5];
  S3[3] = S3[1]; S3[6] = S3[2]; S3[7] = S3[5];

  if (!invert3x3(S3, S3Inv)) return false;

  // T = -S3^{-1} * S2^T
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      TMat[r * 3 + c] = -(
        S3Inv[r * 3 + 0] * S2[c * 3 + 0] +
        S3Inv[r * 3 + 1] * S2[c * 3 + 1] +
        S3Inv[r * 3 + 2] * S2[c * 3 + 2]
      );
    }
  }

  // P = S1 + S2 * T
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      PMat[r * 3 + c] =
        S1[r * 3 + c] +
        S2[r * 3 + 0] * TMat[0 * 3 + c] +
        S2[r * 3 + 1] * TMat[1 * 3 + c] +
        S2[r * 3 + 2] * TMat[2 * 3 + c];
    }
  }

  // M = C1^{-1} * P
  MMat[0] = 0.5 * PMat[6]; MMat[1] = 0.5 * PMat[7]; MMat[2] = 0.5 * PMat[8];
  MMat[3] = -PMat[3];      MMat[4] = -PMat[4];      MMat[5] = -PMat[5];
  MMat[6] = 0.5 * PMat[0]; MMat[7] = 0.5 * PMat[1]; MMat[8] = 0.5 * PMat[2];

  // Characteristic polynomial: lam^3 - tr*lam^2 + c1*lam - det = 0
  const tr = MMat[0] + MMat[4] + MMat[8];
  const m00 = MMat[4] * MMat[8] - MMat[5] * MMat[7];
  const m11 = MMat[0] * MMat[8] - MMat[2] * MMat[6];
  const m22 = MMat[0] * MMat[4] - MMat[1] * MMat[3];
  const c1 = m00 + m11 + m22;
  const detM =
    MMat[0] * m00 -
    MMat[1] * (MMat[3] * MMat[8] - MMat[5] * MMat[6]) +
    MMat[2] * (MMat[3] * MMat[7] - MMat[4] * MMat[6]);

  const nRoots = solveCubicRealRoots(-tr, c1, -detM, eigRoots);
  let bestCond = 0;
  let found = false;

  for (let r = 0; r < nRoots; r++) {
    const lam = eigRoots[r];
    for (let k = 0; k < 9; k++) MlMat[k] = MMat[k];
    MlMat[0] -= lam;
    MlMat[4] -= lam;
    MlMat[8] -= lam;
    if (!nullVector3x3(MlMat, nullVec)) continue;
    const cond = 4 * nullVec[0] * nullVec[2] - nullVec[1] * nullVec[1];
    if (cond > bestCond) {
      bestCond = cond;
      bestA1[0] = nullVec[0];
      bestA1[1] = nullVec[1];
      bestA1[2] = nullVec[2];
      found = true;
    }
  }
  if (!found || bestCond <= 1e-12) return false;

  // Enforce positive-definite orientation (A > 0) so Q(x,y) < 0 inside, > 0 outside
  if (bestA1[0] < 0) {
    bestA1[0] = -bestA1[0];
    bestA1[1] = -bestA1[1];
    bestA1[2] = -bestA1[2];
  }

  for (let r = 0; r < 3; r++) {
    a2Vec[r] =
      TMat[r * 3 + 0] * bestA1[0] +
      TMat[r * 3 + 1] * bestA1[1] +
      TMat[r * 3 + 2] * bestA1[2];
  }

  const A = bestA1[0];
  const B = bestA1[1];
  const C = bestA1[2];
  const D = a2Vec[0];
  const E = a2Vec[1];
  const F = a2Vec[2];

  const denom = 4 * A * C - B * B;
  if (denom <= 1e-12) return false;

  const ncx = (B * E - 2 * C * D) / denom;
  const ncy = (B * D - 2 * A * E) / denom;
  const val = A * ncx * ncx + B * ncx * ncy + C * ncy * ncy + D * ncx + E * ncy + F;
  if (val >= -1e-12) return false;
  const rhs = -val;

  const qTr = A + C;
  const qDf = A - C;
  const qDs = Math.sqrt(qDf * qDf + B * B);
  const lMin = 0.5 * (qTr - qDs);
  const lMax = 0.5 * (qTr + qDs);
  if (lMin <= 1e-12 || lMax <= 1e-12) return false;

  const a = Math.sqrt(rhs / lMin) * sc;
  const b = Math.sqrt(rhs / lMax) * sc;
  const phi = 0.5 * Math.atan2(B, A - C) + Math.PI * 0.5;
  const cx = mx + ncx * sc;
  const cy = my + ncy * sc;

  if (
    !Number.isFinite(cx) || !Number.isFinite(cy) ||
    !Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(phi)
  ) {
    return false;
  }

  // Un-normalize conic coefficients into pixel coordinates for Sampson distance
  const invSc2 = invSc * invSc;
  const Ap = A * invSc2;
  const Bp = B * invSc2;
  const Cp = C * invSc2;
  const Dp = D * invSc - 2 * Ap * mx - Bp * my;
  const Ep = E * invSc - Bp * mx - 2 * Cp * my;
  const Fp = F + Ap * mx * mx + Bp * mx * my + Cp * my * my - D * mx * invSc - E * my * invSc;
  if (
    !Number.isFinite(Ap) || !Number.isFinite(Bp) || !Number.isFinite(Cp) ||
    !Number.isFinite(Dp) || !Number.isFinite(Ep) || !Number.isFinite(Fp)
  ) {
    return false;
  }

  out[HF_OUT_CX] = cx;
  out[HF_OUT_CY] = cy;
  out[HF_OUT_A] = a;
  out[HF_OUT_B] = b;
  out[HF_OUT_PHI] = phi;
  out[HF_OUT_CONIC_A] = Ap;
  out[HF_OUT_CONIC_B] = Bp;
  out[HF_OUT_CONIC_C] = Cp;
  out[HF_OUT_CONIC_D] = Dp;
  out[HF_OUT_CONIC_E] = Ep;
  out[HF_OUT_CONIC_F] = Fp;
  return true;
}

/**
 * 5-iteration Sampson-distance asymmetric IRLS wrapper around Halir & Flusser (1998).
 * Strictly downweights inward glare-pulled rim points (negative Sampson residual)
 * while preserving full tilted-ellipse eccentricity (zero residual on clean tilted rim).
 */
export function fitEllipseHalirFlusserIrls(
  xs: Float32Array,
  ys: Float32Array,
  validMask: Uint8Array,
  count: number,
  maxSize: number,
  out: Float64Array
): boolean {
  const n = Math.min(count, MAX_IRLS_PTS);
  let validCount = 0;
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  for (let i = 0; i < n; i++) {
    if (validMask[i]) {
      const x = xs[i];
      const y = ys[i];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      irlsWeights[i] = 1.0;
      validCount++;
    } else {
      irlsWeights[i] = 0.0;
    }
  }
  if (validCount < 10) return false;

  // Gently pre-downweight deep inward glare dents relative to the outer-rim bounding box
  // so iter=0 of Halir & Flusser does not bend into large (25-40%) localized glare holes.
  const bbCx = 0.5 * (minX + maxX);
  const bbCy = 0.5 * (minY + maxY);
  const bbRx = Math.max(8, 0.5 * (maxX - minX));
  const bbRy = Math.max(8, 0.5 * (maxY - minY));
  for (let i = 0; i < n; i++) {
    if (!validMask[i]) continue;
    const rNorm = Math.hypot((xs[i] - bbCx) / bbRx, (ys[i] - bbCy) / bbRy);
    if (rNorm < 0.64) {
      irlsWeights[i] = 0.1;
    }
  }

  let ok = false;
  for (let iter = 0; iter < 5; iter++) {
    if (!fitEllipseHalirFlusser(xs, ys, irlsWeights, n, hfCandScratch)) {
      break;
    }
    const cx = hfCandScratch[HF_OUT_CX];
    const cy = hfCandScratch[HF_OUT_CY];
    const a = hfCandScratch[HF_OUT_A];
    const b = hfCandScratch[HF_OUT_B];
    if (
      cx < 4 || cx > maxSize - 4 ||
      cy < 4 || cy > maxSize - 4 ||
      a < 6 || b < 6 ||
      a > maxSize * 0.58 || b > maxSize * 0.58 ||
      b / Math.max(1, a) < 0.35
    ) {
      break;
    }
    out.set(hfCandScratch);
    ok = true;

    const A = out[HF_OUT_CONIC_A];
    const B = out[HF_OUT_CONIC_B];
    const C = out[HF_OUT_CONIC_C];
    const D = out[HF_OUT_CONIC_D];
    const E = out[HF_OUT_CONIC_E];
    const F = out[HF_OUT_CONIC_F];

    let errN = 0;
    for (let i = 0; i < n; i++) {
      if (!validMask[i]) continue;
      const x = xs[i];
      const y = ys[i];
      const q = A * x * x + B * x * y + C * y * y + D * x + E * y + F;
      const gx = 2 * A * x + B * y + D;
      const gy = B * x + 2 * C * y + E;
      const gn = Math.hypot(gx, gy) + 1e-9;
      const sDist = q / gn; // < 0 inside (glare pull), > 0 outside
      irlsSignedErr[i] = sDist;
      irlsAbsErr[errN++] = Math.abs(sDist);
    }
    if (errN < 8) break;

    insertionSortF64(irlsAbsErr, errN);
    const mad = Math.max(0.8, 1.4826 * medianSortedF64(irlsAbsErr, errN));
    let activeW = 0;
    for (let i = 0; i < n; i++) {
      if (!validMask[i]) continue;
      const err = irlsSignedErr[i];
      const cut = err < 0 ? 1.8 * mad : 3.5 * mad;
      const u = err / cut;
      if (Math.abs(u) >= 1) {
        irlsWeights[i] = 0;
      } else {
        const t = 1 - u * u;
        const w = t * t;
        irlsWeights[i] = w;
        activeW += w;
      }
    }
    if (activeW < 8) break;
  }

  return ok;
}

/**
 * Exact 1D Möbius projective boost composition along the ellipse minor axis:
 * k_total = (k1 + k2) / (1 + k1 * k2), clamped to safe physical bounds [-0.50, +0.50].
 */
export function composeProjectiveBoost(k1: number, k2: number): number {
  const denom = 1 + k1 * k2;
  const k = Math.abs(denom) > 1e-6 ? (k1 + k2) / denom : k1;
  return Math.max(-0.5, Math.min(0.5, k));
}

/**
 * Compute true projected canonical origin (u=0, v=0) in image ROI pixels from
 * ellipse geometric midpoint (cx, cy), semi-minor axis b, major-axis angle phi, and projective boost k.
 */
export function projectiveTrueCenter(
  cx: number,
  cy: number,
  b: number,
  phi: number,
  k: number,
  out: Float64Array
): void {
  out[0] = cx + Math.sin(phi) * b * k;
  out[1] = cy - Math.cos(phi) * b * k;
}

/**
 * Inverse projective homography in ellipse principal frame:
 * Maps ellipse-normalized (xe, ye) -> canonical disk principal coordinates (uD, vD).
 * Exact inverse of pinhole tilted-circle projection (maps unit circle onto unit circle).
 */
export function projectiveEllipseNormToDisk(
  xe: number,
  ye: number,
  k: number,
  out: Float64Array
): void {
  if (Math.abs(k) < 1e-5) {
    out[0] = xe;
    out[1] = ye;
    return;
  }
  const s1k2 = Math.sqrt(Math.max(1e-6, 1 - k * k));
  const invDen = 1 / Math.max(0.2, 1 + k * ye);
  out[0] = s1k2 * xe * invDen;
  out[1] = (ye + k) * invDen;
}

/**
 * Forward projective homography in ellipse principal frame:
 * Maps canonical disk principal coordinates (uD, vD) -> ellipse-normalized (xe, ye).
 */
export function projectiveDiskToEllipseNorm(
  uD: number,
  vD: number,
  k: number,
  out: Float64Array
): void {
  if (Math.abs(k) < 1e-5) {
    out[0] = uD;
    out[1] = vD;
    return;
  }
  const s1k2 = Math.sqrt(Math.max(1e-6, 1 - k * k));
  const invDen = 1 / Math.max(0.2, 1 - k * vD);
  out[0] = s1k2 * uD * invDen;
  out[1] = (vD - k) * invDen;
}
