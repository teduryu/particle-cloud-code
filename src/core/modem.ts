import { TOTAL_ZONES, ZONES } from './zones.ts';

/**
 * v6 modulation: every cell shows one of two iso-luminant blues per slot.
 *
 * The state itself carries the symbol (+1 violet-leaning, -1 cyan-leaning), so a reflection that
 * washes the colour out makes a symbol weaker but never turns it into the other one.
 *
 * - MID  (sparse mist):    #83AEFC / #2BB9FB, equal linear luminance
 * - DEEP (stacked ridges): #6081F3 / #008AF3, equal linear luminance
 */

/**
 * Slot lengths a sender may use; receivers recognise the one in use from the pilot tone.
 * All are whole numbers of 60 Hz display refreshes (3, 4 and 6).
 */
export const SLOT_DURATIONS_MS = [50, 1000 / 15, 100] as const;
/** 4 display refreshes, 4 frames of a 60 fps camera or 2 of a 30 fps one. */
export const DEFAULT_SLOT_DURATION_MS = SLOT_DURATIONS_MS[1];
/** Share of the full colour swing that is shown. Lower looks calmer, higher carries further. */
export const DEFAULT_CHROMA_DEPTH = 0.6;
/** Raised-cosine colour transition at each slot border. */
export const DEFAULT_RAMP_MS = 16.7;

// Iso-luminant Apple Sky-Blue MID pair (#83AEFC <-> #2BB9FB, ΔY = +0.0005, ΔL* = +0.035, zero visible flicker)
export const COLOR_BLUE_RGB = [0x83 / 255, 0xae / 255, 0xfc / 255] as const;
export const COLOR_CYAN_RGB = [0x2b / 255, 0xb9 / 255, 0xfb / 255] as const;

// Iso-luminant Apple Cobalt DEEP pair (#6081F3 <-> #008AF3, ΔY = -0.0001, ΔL* = -0.010, seamless crests)
export const COLOR_DEEP_BLUE_RGB = [0x60 / 255, 0x81 / 255, 0xf3 / 255] as const;
export const COLOR_DEEP_CYAN_RGB = [0x00 / 255, 0x8a / 255, 0xf3 / 255] as const;

/**
 * Smooth C^1 raised-cosine transition between prevVal, currVal, nextVal over slotPhase in [0, 1).
 * Half of the ramp sits before the slot boundary and half after, giving continuous derivatives
 * and a full flat-top plateau across (1 - rampFrac) of every slot.
 */
export function raisedCosineSlotValue(
  prevVal: number,
  currVal: number,
  nextVal: number,
  slotPhase: number,
  rampFrac: number
): number {
  const halfRamp = 0.5 * Math.min(0.5, Math.max(0, rampFrac));
  if (halfRamp <= 1e-6) return currVal;

  if (slotPhase < halfRamp) {
    if (prevVal === currVal) return currVal;
    const u = 0.5 + 0.5 * (slotPhase / halfRamp); // [0.5, 1.0]
    const w = 0.5 - 0.5 * Math.cos(Math.PI * u);
    return prevVal + (currVal - prevVal) * w;
  }
  if (slotPhase > 1 - halfRamp) {
    if (currVal === nextVal) return currVal;
    const u = 0.5 * ((slotPhase - (1 - halfRamp)) / halfRamp); // [0.0, 0.5]
    const w = 0.5 - 0.5 * Math.cos(Math.PI * u);
    return currVal + (nextVal - currVal) * w;
  }
  return currVal;
}

/** Modulation of all cells in [-1, +1] at `timeMs`. Pilots flip every slot; even slots show their sign. */
export function computeZoneModulation(
  slotStates: readonly Int8Array[],
  timeMs: number,
  slotDurationMs = DEFAULT_SLOT_DURATION_MS,
  rampMs = DEFAULT_RAMP_MS,
  out = new Float32Array(TOTAL_ZONES)
): Float32Array {
  const period = slotStates.length;
  if (period === 0) {
    out.fill(0);
    return out;
  }
  const slot = Math.floor(timeMs / slotDurationMs);
  const phase = timeMs / slotDurationMs - slot;
  const ramp = rampMs / slotDurationMs;
  const curr = ((slot % period) + period) % period;
  const prevStates = slotStates[(curr + period - 1) % period];
  const currStates = slotStates[curr];
  const nextStates = slotStates[(curr + 1) % period];
  const parity = curr % 2 === 0 ? 1 : -1;

  for (const z of ZONES) {
    out[z.id] =
      z.pilotSign !== 0
        ? z.pilotSign * raisedCosineSlotValue(-parity, parity, -parity, phase, ramp)
        : raisedCosineSlotValue(
            prevStates[z.dataIndex],
            currStates[z.dataIndex],
            nextStates[z.dataIndex],
            phase,
            ramp
          );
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
