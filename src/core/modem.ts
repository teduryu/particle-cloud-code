import { DATA_ZONE_LIST, PILOT_ZONE_LIST, TOTAL_ZONES } from './zones.ts';

/**
 * Iso-Luminant Apple Sky-Blue Smooth-Sine Modem (v5.0 Phase 1 Color Science)
 *
 * Audited linear-light iso-luminant Apple Quick Start color pairs (strictly in sRGB gamut,
 * maximizing RGGB Bayer R+2G photodiode energy while maintaining zero luminance flicker):
 * - MID (sparse/base mist):
 *   State +1: #83AEFC -> RGB(131, 174, 252), Y_lin = 0.4213
 *   State -1: #2BB9FB -> RGB( 43, 185, 251), Y_lin = 0.4218 (ΔY = +0.0005, ΔL* = +0.035, 99.8% Bayer R+2G)
 * - DEEP (caustic stacked cobalt ridges):
 *   State +1: #6081F3 -> RGB( 96, 129, 243), Y_lin = 0.2466
 *   State -1: #008AF3 -> RGB(  0, 138, 243), Y_lin = 0.2465 (ΔY = -0.0001, ΔL* = -0.010, +98.0% linear Δ(R-G) vs v4.2, 100.0% Bayer R+2G)
 *
 * Smooth C^inf Raised-Sine Orthogonal Carriers (+19.5% RMS energy vs pure sine, tanh(2.2 * sin)):
 * - Slot duration: 200 ms (5.0 slots/sec -> 1.6 s/block)
 * - Data zones (24 zones): 5.0 Hz W_2 smooth wave (period = 200 ms)
 * - Pilot zones (4 chiral non-adjacent beacons at [0°, 60°, 120°, 210°]):
 *   2.5 Hz W_1 smooth wave (period = 400 ms)
 */

export const DEFAULT_SLOT_DURATION_MS = 200; // 5.0 slots/sec (2.5 Hz pilot / 5.0 Hz data -> 1.6 s/block)
export const DEFAULT_RAMP_MS = 16.7; // Deprecated compatibility stub (carrier uses tanh-softened raised-sine)

// Audited v5.0 MID pair (#83AEFC <-> #2BB9FB, ΔL* = +0.035, ΔY = +0.0005, 99.8% Bayer R+2G)
export const COLOR_BLUE_RGB = [0x83 / 255, 0xae / 255, 0xfc / 255] as const;
export const COLOR_CYAN_RGB = [0x2b / 255, 0xb9 / 255, 0xfb / 255] as const;

// Audited v5.0 DEEP pair (#6081F3 <-> #008AF3, ΔL* = -0.010, ΔY = -0.0001, +98.0% linear Δ(R-G) vs v4.2, 100.0% Bayer R+2G)
export const COLOR_DEEP_BLUE_RGB = [0x60 / 255, 0x81 / 255, 0xf3 / 255] as const;
export const COLOR_DEEP_CYAN_RGB = [0x00 / 255, 0x8a / 255, 0xf3 / 255] as const;

const TANH_GAIN = 2.2;
const INV_TANH_GAIN = 1 / Math.tanh(TANH_GAIN);

/**
 * C^inf smooth raised-sine Manchester wave in [-1, +1].
 * Zero sharp transitions, silky smooth to the human eye, +19.5% higher RMS carrier energy.
 */
export function manchesterWave(bit: 0 | 1, phase: number, _rampFraction = 0.0835): number {
  const polarity = bit === 1 ? 1 : -1;
  const p = ((phase % 1) + 1) % 1;
  return polarity * Math.tanh(TANH_GAIN * Math.sin(2 * Math.PI * p)) * INV_TANH_GAIN;
}

/**
 * Compute the 28-element zone modulation array m[0..27] in [-1, +1]
 * for a given 3-byte slot and timestamp (ms).
 */
export function computeZoneModulation(
  slotBytes: Uint8Array,
  timeMs: number,
  slotDurationMs = DEFAULT_SLOT_DURATION_MS,
  _rampMs = DEFAULT_RAMP_MS,
  out = new Float32Array(TOTAL_ZONES)
): Float32Array {
  const slotPhase = (((timeMs % slotDurationMs) + slotDurationMs) % slotDurationMs) / slotDurationMs;

  // Pilot zones: orthogonal 2.5 Hz W_1 smooth raised-sine wave (period = 2 * slotDurationMs)
  const pilotPeriod = slotDurationMs * 2;
  const pilotPhase = (((timeMs % pilotPeriod) + pilotPeriod) % pilotPeriod) / pilotPeriod;
  const pilotVal = Math.tanh(TANH_GAIN * Math.sin(2 * Math.PI * pilotPhase)) * INV_TANH_GAIN;

  for (const pZone of PILOT_ZONE_LIST) {
    out[pZone.id] = pilotVal;
  }

  // 24 data zones: 5.0 Hz W_2 smooth raised-sine wave carrying 3 bytes MSB-first
  const baseWave = Math.tanh(TANH_GAIN * Math.sin(2 * Math.PI * slotPhase)) * INV_TANH_GAIN;
  for (const dZone of DATA_ZONE_LIST) {
    const bitIdx = dZone.dataBitIndex;
    const byteIdx = bitIdx >> 3;
    const bitPos = 7 - (bitIdx & 7);
    const bit = (slotBytes[byteIdx] >> bitPos) & 1;
    out[dZone.id] = bit === 1 ? baseWave : -baseWave;
  }

  return out;
}

/**
 * Pack 24 hard-decision data bits (MSB-first) into a 3-byte slot.
 */
export function packDataBitsToSlot(bits24: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(3);
  for (let i = 0; i < 24; i++) {
    if (bits24[i] > 0) {
      out[i >> 3] |= 1 << (7 - (i & 7));
    }
  }
  return out;
}

/**
 * Compute the iso-luminant Apple Sky-Blue RGB color (0..1) for modulation m in [-1, +1].
 */
export function modulatedColorRgb(
  m: number,
  chromaDepth = 1.0,
  lumAssist = 0.0
): [number, number, number] {
  const t = Math.max(0, Math.min(1, 0.5 + 0.5 * m * chromaDepth));
  const lumScale = 1.0 + m * lumAssist;
  const r = Math.min(1, (COLOR_CYAN_RGB[0] + (COLOR_BLUE_RGB[0] - COLOR_CYAN_RGB[0]) * t) * lumScale);
  const g = Math.min(1, (COLOR_CYAN_RGB[1] + (COLOR_BLUE_RGB[1] - COLOR_CYAN_RGB[1]) * t) * lumScale);
  const b = Math.min(1, (COLOR_CYAN_RGB[2] + (COLOR_BLUE_RGB[2] - COLOR_CYAN_RGB[2]) * t) * lumScale);
  return [r, g, b];
}
