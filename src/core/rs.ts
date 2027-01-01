/**
 * Shortened Reed-Solomon codec over GF(2^8) with primitive polynomial 0x11D
 * (x^8 + x^4 + x^3 + x^2 + 1), generator alpha = 2, FCR = 0.
 * Default configuration: RS(24, 16) — 8 parity bytes, corrects up to 4 byte errors.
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
  const e = ((GF_LOG[a] * p) % 255 + 255) % 255;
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

function buildGenerator(nsym: number): Uint8Array {
  let g: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < nsym; i++) {
    g = polyMul(g, new Uint8Array([1, GF_EXP[i]]));
  }
  return g;
}

export const RS_DATA_BYTES = 16;
export const RS_PARITY_BYTES = 8;
export const RS_TOTAL_BYTES = RS_DATA_BYTES + RS_PARITY_BYTES; // 24

const GENERATOR = buildGenerator(RS_PARITY_BYTES);

/**
 * Systematic RS(24, 16) encoder: returns 24-byte codeword [data(16), parity(8)].
 */
export function rsEncode(data: Uint8Array): Uint8Array {
  if (data.length !== RS_DATA_BYTES) {
    throw new Error(`RS encoder expects ${RS_DATA_BYTES} bytes, got ${data.length}`);
  }
  const codeword = new Uint8Array(RS_TOTAL_BYTES);
  codeword.set(data, 0);

  const rem = new Uint8Array(RS_TOTAL_BYTES);
  rem.set(data, 0);

  for (let i = 0; i < RS_DATA_BYTES; i++) {
    const coef = rem[i];
    if (coef !== 0) {
      for (let j = 1; j < GENERATOR.length; j++) {
        rem[i + j] ^= gfMul(GENERATOR[j], coef);
      }
    }
  }
  codeword.set(rem.subarray(RS_DATA_BYTES), RS_DATA_BYTES);
  return codeword;
}

export interface RsDecodeResult {
  data: Uint8Array;
  errorsCorrected: number;
}

/**
 * Systematic RS(24, 16) decoder using Berlekamp-Massey + Chien search + Forney.
 * Returns null if more than 4 bytes are corrupted or syndromes fail post-check.
 */
export function rsDecode(received: Uint8Array): RsDecodeResult | null {
  if (received.length !== RS_TOTAL_BYTES) {
    return null;
  }

  const n = RS_TOTAL_BYTES;
  const nsym = RS_PARITY_BYTES;

  // 1. Compute syndromes S_j = sum_{i=0}^{n-1} r[i] * (alpha^j)^(n-1-i)
  const syndromes = new Uint8Array(nsym);
  let hasError = false;
  for (let j = 0; j < nsym; j++) {
    const root = GF_EXP[j];
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc = gfMul(acc, root) ^ received[i];
    }
    syndromes[j] = acc;
    if (acc !== 0) hasError = true;
  }

  if (!hasError) {
    return { data: received.slice(0, RS_DATA_BYTES), errorsCorrected: 0 };
  }

  // 2. Berlekamp-Massey algorithm (ascending degree: lambda[0] = 1)
  let C = new Uint8Array(nsym + 1);
  let B = new Uint8Array(nsym + 1);
  C[0] = 1;
  B[0] = 1;
  let L = 0;
  let m = 1;
  let b = 1;

  for (let k = 0; k < nsym; k++) {
    let d = syndromes[k];
    for (let i = 1; i <= L; i++) {
      d ^= gfMul(C[i], syndromes[k - i]);
    }
    if (d === 0) {
      m++;
    } else {
      const T = C.slice();
      const coef = gfDiv(d, b);
      for (let i = 0; i + m <= nsym; i++) {
        if (B[i] !== 0) {
          C[i + m] ^= gfMul(coef, B[i]);
        }
      }
      if (2 * L <= k) {
        L = k + 1 - L;
        B = T;
        b = d;
        m = 1;
      } else {
        m++;
      }
    }
  }

  if (L === 0 || L > nsym / 2) {
    return null;
  }

  // 3. Chien search: find positions p in [0, n-1] where Lambda(alpha^-p) == 0
  const errPositions: number[] = [];
  for (let p = 0; p < n; p++) {
    const xInv = GF_EXP[(255 - p) % 255];
    let sum = C[0];
    let xPow = xInv;
    for (let i = 1; i <= L; i++) {
      if (C[i] !== 0) {
        sum ^= gfMul(C[i], xPow);
      }
      xPow = gfMul(xPow, xInv);
    }
    if (sum === 0) {
      errPositions.push(p);
    }
  }

  if (errPositions.length !== L) {
    return null;
  }

  // 4. Error evaluator polynomial Omega(x) = S(x) * Lambda(x) mod x^nsym
  const omega = new Uint8Array(nsym);
  for (let i = 0; i < nsym; i++) {
    let acc = 0;
    for (let j = 0; j <= Math.min(i, L); j++) {
      acc ^= gfMul(syndromes[i - j], C[j]);
    }
    omega[i] = acc;
  }

  // 5. Forney algorithm: e_k = X_k * Omega(X_k^-1) / Lambda'(X_k^-1) (since FCR = 0)
  const corrected = received.slice();
  for (const p of errPositions) {
    const Xk = GF_EXP[p];
    const xInv = GF_EXP[(255 - p) % 255];

    // Evaluate Omega(xInv)
    let num = 0;
    let xPow = 1;
    for (let i = 0; i < nsym; i++) {
      if (omega[i] !== 0) num ^= gfMul(omega[i], xPow);
      xPow = gfMul(xPow, xInv);
    }

    // Formal derivative Lambda'(xInv) in GF(2^8): sum over odd i of C[i] * xInv^(i-1)
    let den = 0;
    xPow = 1;
    for (let i = 1; i <= L; i += 2) {
      if (C[i] !== 0) den ^= gfMul(C[i], xPow);
      xPow = gfMul(xPow, gfMul(xInv, xInv));
    }

    if (den === 0) return null;
    const magnitude = gfDiv(gfMul(Xk, num), den);
    const byteIdx = n - 1 - p;
    corrected[byteIdx] ^= magnitude;
  }

  // 6. Post-verification: all syndromes must now be zero
  for (let j = 0; j < nsym; j++) {
    const root = GF_EXP[j];
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc = gfMul(acc, root) ^ corrected[i];
    }
    if (acc !== 0) return null;
  }

  return {
    data: corrected.slice(0, RS_DATA_BYTES),
    errorsCorrected: L,
  };
}
