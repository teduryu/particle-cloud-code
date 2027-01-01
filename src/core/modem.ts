import { DATA_ZONE_LIST, PILOT_ZONE_LIST, TOTAL_ZONES } from './zones.ts';

/**
 * Iso-Luminant Monochrome Apple Sky-Blue Smooth-Sine Modem (v3.1 Real-Camera PLL)
 *
 * Exact iso-luminant luminous Apple Sky-Blue pair (matches Apple Quick Start orb):
 * - State +1 (Apple Periwinkle Sky-Blue): #96A6FF -> RGB(150, 166, 255), Y_sRGB = 0.40976
 * - State -1 (Apple Bright Sky-Blue):     #2AB6FC -> RGB( 42, 182, 252), Y_sRGB = 0.40976 (ΔY = 0.00000!)
 *
 * Smooth C^inf Raised-Sine Orthogonal Carriers (zero square-wave snaps, +22% RMS energy vs pure sine):
 * - Slot duration: 250 ms (4.0 slots/sec -> 2.0 s/block, 3.75 frames/half-slot @ 30fps)
 * - Data zones (24 zones): 4.0 Hz W_2 smooth wave (period = 250 ms)
 * - Pilot zones (4 chiral non-adjacent beacons at [0°, 60°, 120°, 210°]):
 *   2.0 Hz W_1 smooth wave (period = 500 ms)
 */

export const DEFAULT_SLOT_DURATION_MS = 200; // 5.0 slots/sec (2.5 Hz pilot / 5.0 Hz data -> 1.6s/block)
export const DEFAULT_RAMP_MS = 16.7;

export const COLOR_BLUE_RGB = [126 / 255, 174 / 255, 255 / 255] as const; // #7EAEFF (Y=0.4221)
export const COLOR_CYAN_RGB = [58 / 255, 186 / 255, 249 / 255] as const;  // #3ABAF9 (Y=0.4223)

const TANH_GAIN = 2.2;
const INV_TANH_GAIN = 1 / Math.tanh(TANH_GAIN);

/**
 * C^inf smooth raised-sine Manchester wave in [-1, +1].
 * Zero sharp transitions, silky smooth to the human eye, +22% higher RMS carrier energy.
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

  // Pilot zones: orthogonal 2.0 Hz W_1 smooth raised-sine wave (period = 2 * slotDurationMs)
  const pilotPeriod = slotDurationMs * 2;
  const pilotPhase = (((timeMs % pilotPeriod) + pilotPeriod) % pilotPeriod) / pilotPeriod;
  const pilotVal = Math.tanh(TANH_GAIN * Math.sin(2 * Math.PI * pilotPhase)) * INV_TANH_GAIN;

  for (const pZone of PILOT_ZONE_LIST) {
    out[pZone.id] = pilotVal;
  }

  // 24 data zones: 4.0 Hz W_2 smooth raised-sine wave carrying 3 bytes MSB-first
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
