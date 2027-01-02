/**
 * Generalized Shortened Reed-Solomon codec over GF(2^8) with primitive polynomial 0x11D
 * (x^8 + x^4 + x^3 + x^2 + 1), generator alpha = 2, FCR = 0.
 *
 * v5.1 Profiles:
 * - Short 8-slot profile:     RS(32, 18) — 14 parity bytes, corrects up to 7 byte errors (14 erasures).
 * - Standard 12-slot profile: RS(48, 28) — 20 parity bytes, corrects up to 10 byte errors (20 erasures).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(function initGaloisTables() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

export function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

export function gfDiv(a: number, b: number): number {
  if (b === 0) throw new Error('GF(2^8) division by zero');
  if (a === 0) return 0;
  return GF_EXP[(GF_LOG[a] + 255 - GF_LOG[b]) % 255];
}

export function gfPow(a: number, p: number): number {
  if (p === 0) return 1;
  if (a === 0) return 0;
  const e = (((GF_LOG[a] * p) % 255) + 255) % 255;
  return GF_EXP[e];
}

function polyMul(p: Uint8Array, q: Uint8Array): Uint8Array {
  const out = new Uint8Array(p.length + q.length - 1);
  for (let i = 0; i < p.length; i++) {
    if (p[i] === 0) continue;
    for (let j = 0; j < q.length; j++) {
      out[i + j] ^= gfMul(p[i], q[j]);
    }
  }
  return out;
}

const generatorCache = new Map<number, Uint8Array>();

function getGenerator(nsym: number): Uint8Array {
  let g = generatorCache.get(nsym);
  if (!g) {
    g = new Uint8Array([1]);
    for (let i = 0; i < nsym; i++) {
      g = polyMul(g, new Uint8Array([1, GF_EXP[i]]));
    }
    generatorCache.set(nsym, g);
  }
  return g;
}

export interface RsProfile {
  readonly id: 0 | 1;
  readonly name: 'short' | 'standard';
  readonly n: number;
  readonly k: number;
  readonly nsym: number;
  readonly maxErrors: number;
  readonly slots: number;
}

export const RS_PROFILE_SHORT: RsProfile = {
  id: 0,
  name: 'short',
  n: 32,
  k: 18,
  nsym: 14,
  maxErrors: 7,
  slots: 8,
};

export const RS_PROFILE_STANDARD: RsProfile = {
  id: 1,
  name: 'standard',
  n: 48,
  k: 28,
  nsym: 20,
  maxErrors: 10,
  slots: 12,
};

// Default exported constants correspond to the 8-slot short profile RS(32, 18)
export const RS_DATA_BYTES = RS_PROFILE_SHORT.k;     // 18
export const RS_PARITY_BYTES = RS_PROFILE_SHORT.nsym; // 14
export const RS_TOTAL_BYTES = RS_PROFILE_SHORT.n;    // 32

// Preallocated hot-path decoder scratch buffers (supports up to n=64, nsym=24)
const MAX_NSYM = 24;
const MAX_N = 64;
const scratchSyndromes = new Uint8Array(MAX_NSYM);
const scratchC = new Uint8Array(MAX_NSYM + 1);
const scratchB = new Uint8Array(MAX_NSYM + 1);
const scratchT = new Uint8Array(MAX_NSYM + 1);
const scratchOmega = new Uint8Array(MAX_NSYM);
const scratchErrPos = new Int32Array(MAX_NSYM);
const scratchCorrected = new Uint8Array(MAX_N);
const scratchGamma = new Uint8Array(MAX_NSYM + 1);
const scratchModSyn = new Uint8Array(MAX_NSYM);
const scratchPsi = new Uint8Array(MAX_NSYM + 1);
const scratchAllPos = new Int32Array(MAX_NSYM);
const scratchIsErasure = new Uint8Array(MAX_N);

/**
 * Systematic shortened RS(k + nsym, k) encoder: returns [data(k), parity(nsym)].
 */
export function rsEncode(data: Uint8Array, nsym = RS_PARITY_BYTES): Uint8Array {
  const k = data.length;
  const n = k + nsym;
  if (nsym < 2 || nsym > MAX_NSYM || n > 255) {
    throw new Error(`Unsupported RS(${n}, ${k}) parameters`);
  }
  const gen = getGenerator(nsym);
  const codeword = new Uint8Array(n);
  codeword.set(data, 0);

  const rem = new Uint8Array(n);
  rem.set(data, 0);

  for (let i = 0; i < k; i++) {
    const coef = rem[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        rem[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  codeword.set(rem.subarray(k), k);
  return codeword;
}

export interface RsDecodeResult {
  data: Uint8Array;
  errorsCorrected: number;
}

/**
 * Systematic shortened RS(n, n - nsym) decoder using Berlekamp-Massey + Chien search + Forney.
 * Returns null if more than floor(nsym / 2) bytes are corrupted or syndromes fail post-check.
 */
export function rsDecode(received: Uint8Array, nsym = RS_PARITY_BYTES): RsDecodeResult | null {
  const n = received.length;
  const kData = n - nsym;
  if (kData <= 0 || nsym < 2 || nsym > MAX_NSYM || n > MAX_N) {
    return null;
  }

  // 1. Compute syndromes S_j = sum_{i=0}^{n-1} r[i] * (alpha^j)^(n-1-i)
  let hasError = false;
  for (let j = 0; j < nsym; j++) {
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc = (acc === 0 ? 0 : GF_EXP[GF_LOG[acc] + j]) ^ received[i];
    }
    scratchSyndromes[j] = acc;
    if (acc !== 0) hasError = true;
  }

  if (!hasError) {
    return { data: received.slice(0, kData), errorsCorrected: 0 };
  }

  // 2. Berlekamp-Massey algorithm (ascending degree: lambda[0] = 1)
  scratchC.fill(0, 0, nsym + 1);
  scratchB.fill(0, 0, nsym + 1);
  scratchC[0] = 1;
  scratchB[0] = 1;
  let L = 0;
  let m = 1;
  let b = 1;

  for (let k = 0; k < nsym; k++) {
    let d = scratchSyndromes[k];
    for (let i = 1; i <= L; i++) {
      d ^= gfMul(scratchC[i], scratchSyndromes[k - i]);
    }
    if (d === 0) {
      m++;
    } else {
      for (let i = 0; i <= nsym; i++) scratchT[i] = scratchC[i];
      const coef = gfDiv(d, b);
      for (let i = 0; i + m <= nsym; i++) {
        if (scratchB[i] !== 0) {
          scratchC[i + m] ^= gfMul(coef, scratchB[i]);
        }
      }
      if (2 * L <= k) {
        L = k + 1 - L;
        for (let i = 0; i <= nsym; i++) scratchB[i] = scratchT[i];
        b = d;
        m = 1;
      } else {
        m++;
      }
    }
  }

  if (L === 0 || L > (nsym >> 1)) {
    return null;
  }

  // 3. Chien search: find positions p in [0, n-1] where Lambda(alpha^-p) == 0
  let errCount = 0;
  for (let p = 0; p < n; p++) {
    const xInv = p === 0 ? 1 : GF_EXP[255 - p];
    let sum = scratchC[0];
    let xPow = xInv;
    for (let i = 1; i <= L; i++) {
      if (scratchC[i] !== 0) {
        sum ^= gfMul(scratchC[i], xPow);
      }
      xPow = gfMul(xPow, xInv);
    }
    if (sum === 0) {
      scratchErrPos[errCount++] = p;
    }
  }

  if (errCount !== L) {
    return null;
  }

  // 4. Error evaluator polynomial Omega(x) = S(x) * Lambda(x) mod x^nsym
  for (let i = 0; i < nsym; i++) {
    let acc = 0;
    const lim = i < L ? i : L;
    for (let j = 0; j <= lim; j++) {
      acc ^= gfMul(scratchSyndromes[i - j], scratchC[j]);
    }
    scratchOmega[i] = acc;
  }

  // 5. Forney algorithm: e_k = X_k * Omega(X_k^-1) / Lambda'(X_k^-1) (since FCR = 0)
  for (let i = 0; i < n; i++) scratchCorrected[i] = received[i];
  for (let e = 0; e < errCount; e++) {
    const p = scratchErrPos[e];
    const Xk = GF_EXP[p];
    const xInv = p === 0 ? 1 : GF_EXP[255 - p];

    let num = 0;
    let xPow = 1;
    for (let i = 0; i < nsym; i++) {
      if (scratchOmega[i] !== 0) num ^= gfMul(scratchOmega[i], xPow);
      xPow = gfMul(xPow, xInv);
    }

    let den = 0;
    xPow = 1;
    const xInv2 = gfMul(xInv, xInv);
    for (let i = 1; i <= L; i += 2) {
      if (scratchC[i] !== 0) den ^= gfMul(scratchC[i], xPow);
      xPow = gfMul(xPow, xInv2);
    }

    if (den === 0) return null;
    const magnitude = gfDiv(gfMul(Xk, num), den);
    const byteIdx = n - 1 - p;
    scratchCorrected[byteIdx] ^= magnitude;
  }

  // 6. Post-verification: all syndromes must now be zero
  for (let j = 0; j < nsym; j++) {
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc = (acc === 0 ? 0 : GF_EXP[GF_LOG[acc] + j]) ^ scratchCorrected[i];
    }
    if (acc !== 0) return null;
  }

  return {
    data: scratchCorrected.slice(0, kData),
    errorsCorrected: L,
  };
}

/**
 * Errors-and-erasures shortened RS(n, n - nsym) decoder using Forney modified syndromes +
 * Berlekamp-Massey + Chien search + Forney magnitude formula.
 * Corrects `v` unknown byte errors and `e` known byte erasures whenever `2*v + e <= nsym`.
 * `erasureByteIndices` contains distinct codeword byte indices in [0, n - 1].
 */
export function rsDecodeWithErasures(
  received: Uint8Array,
  nsym: number,
  erasureByteIndices: Int32Array | readonly number[],
  erasureCount: number
): RsDecodeResult | null {
  if (erasureCount <= 0) {
    return rsDecode(received, nsym);
  }
  const n = received.length;
  const kData = n - nsym;
  if (kData <= 0 || nsym < 2 || nsym > MAX_NSYM || n > MAX_N) {
    return null;
  }

  // 1. Compute syndromes S_j = sum_{i=0}^{n-1} r[i] * (alpha^j)^(n-1-i)
  let hasError = false;
  for (let j = 0; j < nsym; j++) {
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc = (acc === 0 ? 0 : GF_EXP[GF_LOG[acc] + j]) ^ received[i];
    }
    scratchSyndromes[j] = acc;
    if (acc !== 0) hasError = true;
  }
  if (!hasError) {
    return { data: received.slice(0, kData), errorsCorrected: 0 };
  }

  // 2. Build erasure locator polynomial Gamma(x) = prod_{j=0}^{e-1} (1 + X_j * x)
  scratchGamma.fill(0, 0, nsym + 1);
  scratchGamma[0] = 1;
  scratchIsErasure.fill(0, 0, n);
  const limit = Math.min(erasureCount, erasureByteIndices.length);
  let validE = 0;
  for (let j = 0; j < limit; j++) {
    const byteIdx = erasureByteIndices[j];
    if (byteIdx < 0 || byteIdx >= n || scratchIsErasure[byteIdx]) continue;
    if (validE >= nsym) return null;
    scratchIsErasure[byteIdx] = 1;
    const p = n - 1 - byteIdx;
    const X = GF_EXP[p];
    scratchAllPos[validE] = p;
    for (let d = validE + 1; d >= 1; d--) {
      scratchGamma[d] ^= gfMul(scratchGamma[d - 1], X);
    }
    validE++;
  }
  if (validE === 0) {
    return rsDecode(received, nsym);
  }

  // 3. Forney modified syndromes T(x) = S(x) * Gamma(x) mod x^nsym
  for (let i = 0; i < nsym; i++) {
    let acc = 0;
    const lim = i < validE ? i : validE;
    for (let j = 0; j <= lim; j++) {
      acc ^= gfMul(scratchSyndromes[i - j], scratchGamma[j]);
    }
    scratchModSyn[i] = acc;
  }

  // 4. Berlekamp-Massey on T_{validE .. nsym-1} to find unknown error locator Lambda(x)
  const remSyn = nsym - validE;
  scratchC.fill(0, 0, nsym + 1);
  scratchB.fill(0, 0, nsym + 1);
  scratchC[0] = 1;
  scratchB[0] = 1;
  let L = 0;
  let m = 1;
  let b = 1;

  for (let k = 0; k < remSyn; k++) {
    let d = scratchModSyn[validE + k];
    for (let i = 1; i <= L; i++) {
      d ^= gfMul(scratchC[i], scratchModSyn[validE + k - i]);
    }
    if (d === 0) {
      m++;
    } else {
      for (let i = 0; i <= remSyn; i++) scratchT[i] = scratchC[i];
      const coef = gfDiv(d, b);
      for (let i = 0; i + m <= remSyn; i++) {
        if (scratchB[i] !== 0) {
          scratchC[i + m] ^= gfMul(coef, scratchB[i]);
        }
      }
      if (2 * L <= k) {
        L = k + 1 - L;
        for (let i = 0; i <= remSyn; i++) scratchB[i] = scratchT[i];
        b = d;
        m = 1;
      } else {
        m++;
      }
    }
  }

  if (2 * L + validE > nsym) {
    return null;
  }

  // 5. Chien search for L unknown error positions (must not collide with erasure positions)
  let errCount = 0;
  if (L > 0) {
    for (let p = 0; p < n; p++) {
      const byteIdx = n - 1 - p;
      if (scratchIsErasure[byteIdx]) continue;
      const xInv = p === 0 ? 1 : GF_EXP[255 - p];
      let sum = scratchC[0];
      let xPow = xInv;
      for (let i = 1; i <= L; i++) {
        if (scratchC[i] !== 0) sum ^= gfMul(scratchC[i], xPow);
        xPow = gfMul(xPow, xInv);
      }
      if (sum === 0) {
        scratchAllPos[validE + errCount] = p;
        errCount++;
      }
    }
    if (errCount !== L) {
      return null;
    }
  }

  // 6. Combined locator Psi(x) = Lambda(x) * Gamma(x), degree = L + validE
  const totalDeg = L + validE;
  scratchPsi.fill(0, 0, totalDeg + 1);
  for (let i = 0; i <= L; i++) {
    if (scratchC[i] === 0) continue;
    for (let j = 0; j <= validE; j++) {
      if (scratchGamma[j] !== 0) {
        scratchPsi[i + j] ^= gfMul(scratchC[i], scratchGamma[j]);
      }
    }
  }

  // 7. Error+erasure evaluator Omega(x) = S(x) * Psi(x) mod x^nsym
  for (let i = 0; i < nsym; i++) {
    let acc = 0;
    const lim = i < totalDeg ? i : totalDeg;
    for (let j = 0; j <= lim; j++) {
      acc ^= gfMul(scratchSyndromes[i - j], scratchPsi[j]);
    }
    scratchOmega[i] = acc;
  }

  // 8. Forney magnitude evaluation at all (validE + L) positions
  for (let i = 0; i < n; i++) scratchCorrected[i] = received[i];
  let actualCorrected = 0;
  for (let idx = 0; idx < totalDeg; idx++) {
    const p = scratchAllPos[idx];
    const Xk = GF_EXP[p];
    const xInv = p === 0 ? 1 : GF_EXP[255 - p];

    let num = 0;
    let xPow = 1;
    for (let i = 0; i < nsym; i++) {
      if (scratchOmega[i] !== 0) num ^= gfMul(scratchOmega[i], xPow);
      xPow = gfMul(xPow, xInv);
    }

    let den = 0;
    xPow = 1;
    const xInv2 = gfMul(xInv, xInv);
    for (let i = 1; i <= totalDeg; i += 2) {
      if (scratchPsi[i] !== 0) den ^= gfMul(scratchPsi[i], xPow);
      xPow = gfMul(xPow, xInv2);
    }

    if (den === 0) return null;
    const magnitude = gfDiv(gfMul(Xk, num), den);
    if (magnitude !== 0) {
      scratchCorrected[n - 1 - p] ^= magnitude;
      actualCorrected++;
    }
  }

  // 9. Post-verification: all syndromes must now be zero
  for (let j = 0; j < nsym; j++) {
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc = (acc === 0 ? 0 : GF_EXP[GF_LOG[acc] + j]) ^ scratchCorrected[i];
    }
    if (acc !== 0) return null;
  }

  return {
    data: scratchCorrected.slice(0, kData),
    errorsCorrected: actualCorrected,
  };
}
