import type { OrbEllipse } from './orbDetector.ts';

/**
 * Polar colour map of the orb: POLAR_WIDTH angles x POLAR_HEIGHT radii, in the affine frame of the
 * tracked ellipse (image axes, perspective not yet removed).
 *
 * Each texel holds R - G in linear light. A reflection adds roughly equal linear light to red and
 * green, so it drops out of this difference; only clipping or a coloured reflection disturbs it.
 */
export const POLAR_WIDTH = 120;
export const POLAR_HEIGHT = 16;
export const POLAR_TEXELS = POLAR_WIDTH * POLAR_HEIGHT;
export const POLAR_R_MAX = 0.96;

export interface PolarFrame {
  timeMs: number;
  /** Linear-light R - G per texel. */
  readonly signal: Float32Array;
  /** Number of unclipped pixels averaged into the texel; 0 = nothing seen. */
  readonly weight: Float32Array;
}

export function createPolarFrame(): PolarFrame {
  return {
    timeMs: 0,
    signal: new Float32Array(POLAR_TEXELS),
    weight: new Float32Array(POLAR_TEXELS),
  };
}

export function texelRadius(row: number): number {
  return ((row + 0.5) / POLAR_HEIGHT) * POLAR_R_MAX;
}
export function texelAngle(bin: number): number {
  return ((bin + 0.5) / POLAR_WIDTH) * 2 * Math.PI;
}

const LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const x = i / 255;
  LINEAR[i] = x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}
const CLIP_LEVEL = 253;

/** Average an RGBA crop into the polar map of ellipse `e`. */
export function samplePolar(
  rgba: Uint8ClampedArray,
  size: number,
  e: OrbEllipse,
  out: PolarFrame
): void {
  const { signal, weight } = out;
  signal.fill(0);
  weight.fill(0);
  const c = Math.cos(e.phi);
  const s = Math.sin(e.phi);
  const reach = Math.ceil(Math.max(e.a, e.b)) + 1;
  const x0 = Math.max(0, Math.floor(e.cx - reach));
  const x1 = Math.min(size - 1, Math.ceil(e.cx + reach));
  const y0 = Math.max(0, Math.floor(e.cy - reach));
  const y1 = Math.min(size - 1, Math.ceil(e.cy + reach));
  const rowScale = POLAR_HEIGHT / POLAR_R_MAX;
  const binScale = POLAR_WIDTH / (2 * Math.PI);

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - e.cx;
      const dy = y - e.cy;
      const xe = (c * dx + s * dy) / e.a;
      const ye = (-s * dx + c * dy) / e.b;
      const row = Math.floor(Math.hypot(xe, ye) * rowScale);
      if (row >= POLAR_HEIGHT) continue;
      const i = (y * size + x) * 4;
      const r = rgba[i];
      const g = rgba[i + 1];
      if (r >= CLIP_LEVEL || g >= CLIP_LEVEL) continue;
      let ang = Math.atan2(s * xe + c * ye, c * xe - s * ye);
      if (ang < 0) ang += 2 * Math.PI;
      const t = row * POLAR_WIDTH + (Math.floor(ang * binScale) % POLAR_WIDTH);
      signal[t] += LINEAR[r] - LINEAR[g];
      weight[t] += 1;
    }
  }
  for (let t = 0; t < POLAR_TEXELS; t++) {
    if (weight[t] > 0) signal[t] /= weight[t];
  }
}
