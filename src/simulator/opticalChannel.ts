import {
  computeZoneModulation,
  DEFAULT_RAMP_MS,
  DEFAULT_SLOT_DURATION_MS,
  modulatedColorRgb,
} from '../core/modem.ts';
import { EncodedMessage } from '../core/protocol.ts';
import { sampleZoneIndex } from '../core/zones.ts';
import { ROI_SIZE } from '../decoder/cvPipeline.ts';

/**
 * Phase 1 Synthetic Optical Channel Simulator.
 * Renders a realistic degraded 128x128 RGBA camera frame directly from an EncodedMessage,
 * injecting:
 * - Arbitrary 0..360° rotation
 * - 0..35° 3D perspective tilt (elliptical foreshortening)
 * - Handheld translational tremor (px) and micro roll (°)
 * - Night Shift warm color cast (blue attenuation + warm tint)
 * - Specular screen glare hotspot
 * - Gaussian sensor read noise
 *
 * Used both in automated Vitest CI benchmarks and in the interactive Loopback tab!
 */

export interface OpticalChannelParams {
  rotationDeg: number;     // 0..360
  tiltDeg: number;         // 0..35 (elliptical b/a = cos(tilt))
  tiltAxisDeg: number;     // 0..180
  tremorPx: number;        // max handheld shift in px (e.g. 0..8)
  noiseSigma: number;      // 0..25 (8-bit Gaussian read noise)
  nightShift: number;      // 0..1 (1 = heavy Night Shift warm tint)
  glareIntensity: number;  // 0..1 (localized specular reflection spot)
  chromaDepth: number;     // 0..1
  lumAssist: number;       // 0..0.04
  theme: 'light' | 'dark';
  slotDurationMs: number;
}

export const DEFAULT_CHANNEL_PARAMS: OpticalChannelParams = {
  rotationDeg: 0,
  tiltDeg: 0,
  tiltAxisDeg: 25,
  tremorPx: 2.0,
  noiseSigma: 6.0,
  nightShift: 0.0,
  glareIntensity: 0.0,
  chromaDepth: 1.0,
  lumAssist: 0.0,
  theme: 'light',
  slotDurationMs: DEFAULT_SLOT_DURATION_MS,
};

function gaussianRand(rng: () => number): number {
  const u1 = Math.max(1e-6, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Synthesize a single degraded 128x128 RGBA camera frame at timestamp timeMs.
 */
export function synthesizeCameraFrame(
  msg: EncodedMessage,
  timeMs: number,
  params: Partial<OpticalChannelParams> = {},
  rng: () => number = Math.random
): Uint8ClampedArray {
  const p = { ...DEFAULT_CHANNEL_PARAMS, ...params };
  const size = ROI_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);

  const slotIdx = Math.floor(timeMs / p.slotDurationMs) % msg.slots.length;
  const zoneMod = computeZoneModulation(
    msg.slots[slotIdx],
    timeMs,
    p.slotDurationMs,
    DEFAULT_RAMP_MS
  );

  // Simulated handheld tremor (smoothly drifting + small jitter)
  const dx = Math.sin(timeMs * 0.0045) * p.tremorPx + (rng() - 0.5) * p.tremorPx * 0.35;
  const dy = Math.cos(timeMs * 0.0038) * p.tremorPx + (rng() - 0.5) * p.tremorPx * 0.35;
  const cx = size * 0.5 + dx;
  const cy = size * 0.5 + dy;

  const baseR = size * 0.39;
  const a = baseR;
  const b = baseR * Math.cos((p.tiltDeg * Math.PI) / 180);
  const phi = (p.tiltAxisDeg * Math.PI) / 180;
  const cosP = Math.cos(phi);
  const sinP = Math.sin(phi);
  const rotRad = (p.rotationDeg * Math.PI) / 180;

  const bgR = p.theme === 'dark' ? 12 : 252;
  const bgG = p.theme === 'dark' ? 15 : 252;
  const bgB = p.theme === 'dark' ? 22 : 252;

  // Glare hotspot position (top-right quadrant of orb)
  const gx = cx + baseR * 0.35;
  const gy = cy - baseR * 0.30;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Inverse affine map from pixel (x, y) to canonical disk (u, v)
      const rx = x - cx;
      const ry = y - cy;
      const u = (cosP * rx + sinP * ry) / a;
      const v = (-sinP * rx + cosP * ry) / b;
      const dist = Math.hypot(u, v);

      let rF = bgR;
      let gF = bgG;
      let bF = bgB;

      if (dist <= 1.04) {
        const zIdx = sampleZoneIndex(u, v, rotRad, 0.0);
        const modVal = zIdx >= 0 ? zoneMod[zIdx] : 0;
        const [cr, cg, cb] = modulatedColorRgb(modVal, p.chromaDepth, p.lumAssist);

        // Organic radial alpha density (denser on ring shell, soft outer halo)
        let alpha = 0.78;
        if (dist < 0.14) alpha = 0.40 + 2.5 * dist;
        else if (dist > 0.94) alpha = Math.max(0, 0.78 * (1 - (dist - 0.94) / 0.10));

        // Add subtle decorative swirl texture (unmodulated)
        const swirl = 0.05 * Math.sin(dist * 12 + Math.atan2(v, u) * 3 - timeMs * 0.002);
        alpha = Math.max(0, Math.min(1, alpha + swirl));

        rF = bgR * (1 - alpha) + cr * 255 * alpha;
        gF = bgG * (1 - alpha) + cg * 255 * alpha;
        bF = bgB * (1 - alpha) + cb * 255 * alpha;
      }

      // Night Shift warm color cast (cuts blue by up to ~40%, shifts warm)
      if (p.nightShift > 0) {
        bF *= 1 - 0.40 * p.nightShift;
        gF *= 1 - 0.08 * p.nightShift;
        rF = Math.min(255, rF + 14 * p.nightShift);
      }

      // Specular glare spot
      if (p.glareIntensity > 0) {
        const gd2 = (x - gx) * (x - gx) + (y - gy) * (y - gy);
        const glare = p.glareIntensity * 220 * Math.exp(-gd2 / (2 * 9 * 9));
        rF += glare;
        gF += glare;
        bF += glare;
      }

      // Gaussian read noise
      if (p.noiseSigma > 0) {
        const n = gaussianRand(rng) * p.noiseSigma;
        rF += n;
        gF += n;
        bF += n;
      }

      const idx = (y * size + x) * 4;
      rgba[idx] = Math.max(0, Math.min(255, Math.round(rF)));
      rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(gF)));
      rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(bF)));
      rgba[idx + 3] = 255;
    }
  }

  return rgba;
}
